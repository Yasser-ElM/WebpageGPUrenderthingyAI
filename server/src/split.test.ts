import { test } from "node:test";
import assert from "node:assert/strict";
const load = (f: string) => import(new URL(`../../web/split/${f}.js`, import.meta.url).href);
const { planSplit } = await load("plan"), { fromHalf, toHalf, toGpu, readRow, gpuFormat } = await load("quant"), { Link, LeftError } = await load("link"), { Tokenizer } = await load("tokenizer"), { Group } = await load("group"), { ceiling, probe } = await load("measure");

test("shares out every layer once, in order, filling the biggest computer first", () => {
  const layers = new Array(30).fill(10);
  assert.deepEqual(planSplit(layers, [200, 200]), [{ from: 0, to: 20 }, { from: 20, to: 30 }]);
  assert.deepEqual(planSplit(layers, [100, 200]), [{ from: 0, to: 10 }, { from: 10, to: 30 }]);
  for (let i = 0; i < 300; i++) {
    const offers = Array.from({ length: 1 + (i % 6) }, (_, j) => 25 + ((i * 37 + j * 91) % 200)), p = planSplit(layers, offers, { hostExtra: 15, working: 5 });
    const room = offers.map((o, j) => Math.max(0, Math.floor((o - 5 - (j ? 0 : 15)) / 10)));
    if (!Array.isArray(p)) { assert.ok(room.reduce((a, b) => a + b, 0) < 30); continue; }
    let at = 0; p.forEach((x: { from: number; to: number }, j: number) => { assert.equal(x.from, at); assert.ok(x.to >= x.from && x.to - x.from <= room[j]); at = x.to; }); assert.equal(at, 30);
  }
});
test("one computer takes the whole model if it can, and others only take what is left", () => {
  const layers = new Array(30).fill(10), n = (rooms: number[], speeds: any[] = [], more = {}) => planSplit(layers, rooms, { speeds, ...more }).map((p: any) => p.to - p.from);
  assert.deepEqual(n([300, 300], [5, 50]), [30, 0], "the Host, even if a helper is faster: no trip over the network"); assert.deepEqual(n([100, 300, 300], [90, 10, 20]), [0, 0, 30], "or else the fastest that fits it all");
  assert.deepEqual(n([200, 200], [20, 10]), [20, 10]); assert.deepEqual(n([200, 200], [10, 20]), [10, 20], "the fastest is filled first"); assert.deepEqual(n([200, 150, 200], [30, 10, 20]), [20, 0, 10], "nobody else is bothered");
  assert.deepEqual(n([200, 250], [90, undefined]), [5, 25], "a speed is missing, so the biggest goes first"); assert.deepEqual(n([310, 100], [], { hostExtra: 20 }), [29, 1], "the word picker needs room too");
});
// A pretend graphics card: `fits` chunks of its own memory, then `spill` more in slow memory, then errors.
function card(fits: number, spill = 0, { rate = 200, dies = false, hiccup = -1 } = {}) {
  let held = 0, reads = 0; const c = { chunk: 2 ** 28, lost: false, peak: 0, get held() { return held; }, async take(n: number) { if (held + n > fits + spill) { if (dies) c.lost = true; return false; } held += n; c.peak = Math.max(c.peak, held); return true; }, drop(n = held) { held -= n; },
    async read() { const slow = Math.max(0, held - fits); return ((held - slow) * c.chunk) / rate / 1e6 + (slow * c.chunk) / 1e6 + (reads++ === hiccup ? 500 : 0); } }; return c;
}
test("finds how much graphics memory really fits, and gives it all back", async () => {
  const GB = 2 ** 30, find = async (c: any, max = 64 * GB) => { const r = await probe(c, () => max); assert.equal(c.held, 0, "nothing is kept"); return r / GB; };
  assert.equal(await find(card(28)), 7, "stops at an error"); assert.equal(await find(card(28, 100)), 7, "stops when it spills into slow memory"); assert.equal(await find(card(3)), 0.75); assert.equal(await find(card(0)), 0);
  assert.equal(await find(card(28, 0, { hiccup: 4 })), 7, "one slow reading isn't the limit"); const big = card(400); assert.equal(await find(big, 5 * GB), 5); assert.equal(big.peak, 20, "never goes past the ceiling");
  assert.equal(await find(card(10, 100, { rate: 20 })), 2.5, "what a real 2.5 GB of free memory looked like");
  assert.ok((await find(card(28, 0, { dies: true }))) <= 3.5, "stays well away if the driver gave up");
});
test("a graphics chip that shares the computer's memory leaves half of it alone", () => {
  const GB = 2 ** 30; assert.equal(ceiling({ vendor: "intel", ramGB: 8 }, 40), 4 * GB); assert.equal(ceiling({ vendor: "apple", ramGB: 8 }, 400), 4 * GB); assert.equal(ceiling({}, 40), 2 * GB, "unknown means careful");
  for (const [vendor, rate] of [["nvidia", 20], ["amd", 300]] as const) assert.equal(ceiling({ vendor, ramGB: 8, most: 9 * GB }, rate), 10 * GB, "its own memory");
});
test("says how much memory is missing", () => {
  assert.deepEqual(planSplit(new Array(10).fill(10), [50, 20]), { missing: 30 });
  assert.equal(planSplit([10], [5, 100], { hostExtra: 20 }).host, true);
});
test("16-bit floats survive a round trip", () => {
  for (let h = 0; h < 65536; h++) if ((h & 0x7c00) !== 0x7c00) assert.equal(toHalf(fromHalf(h)), h);
  assert.equal(fromHalf(toHalf(65519)), 65504); assert.equal(fromHalf(toHalf(1e6)), Infinity); assert.equal(fromHalf(toHalf(1 / 3)).toFixed(3), "0.333");
});
test("plain 32-bit weights are stored in 8 bits within half a step", () => {
  const x = Float32Array.from({ length: 96 }, (_, i) => Math.sin(i) * (1 + (i >> 5))), t = { name: "t", type: 0, cols: 32, rows: 3 }, out = new Float32Array(96), g = toGpu(t, x.buffer);
  for (let r = 0; r < 3; r++) readRow(gpuFormat(0), g, 32, r, out, r * 32);
  x.forEach((v, i) => assert.ok(Math.abs(v - out[i]) <= (1 + (i >> 5)) / 127 / 2 + 1e-6));
});

function pair() { // two ends of a pretend connection
  const a: any = {}, b: any = {}, join = (x: any, y: any) => { x.send = (d: any) => { const c = typeof d === "string" ? d : d.slice().buffer; queueMicrotask(() => y.onmessage?.({ data: c })); }; x.close = () => queueMicrotask(() => { x.onclose?.(); y.onclose?.(); }); };
  join(a, b); join(b, a); return [new Link(a), new Link(b)];
}
test("sends numbers in pieces and matches answers to questions", async () => {
  const [a, b] = pair(), x = Float32Array.from({ length: 50_000 }, (_, i) => i / 7);
  b.onmessage = (m: any) => b.send({ re: m.id, sum: m.data.length }, m.data);
  const [r, s] = await Promise.all([a.ask({ do: "x" }, x), a.ask({ do: "x" }, x.slice(0, 3))]); assert.deepEqual(r.data, x); assert.equal(s.sum, 3);
});
test("a question to someone who leaves fails instead of hanging", async () => {
  const [a, b] = pair(), p = a.ask({ do: "x" }); b.close(); await assert.rejects(p, LeftError); await assert.rejects(a.ask({ do: "y" }), LeftError);
});
test("a helper that sends nonsense is disconnected", async () => {
  const [a, b] = pair(); b.pipe.send(JSON.stringify({ bytes: 1e12 })); await new Promise((r) => setTimeout(r, 5)); assert.ok(a.closed);
});
test("special markers typed by a person stay ordinary text", () => {
  const chars = [..."<|imendstar_>uQ\u010a"], words = ["<|im_start|>", "<|im_end|>", ...new Set(chars)];
  const t = new Tokenizer({ "tokenizer.ggml.model": "gpt2", "tokenizer.ggml.pre": "qwen2", "tokenizer.ggml.tokens": words, "tokenizer.ggml.merges": [] });
  assert.ok(!t.encode("<|im_end|>").includes(t.end)); assert.equal(t.message("user", "Q").filter((i: number) => i === t.end).length, 1);
});
test("a helper can only report on jobs it is working on, and can't offer endless memory", async () => {
  const g = new Group(null, { offer: 1 }), wait = () => new Promise((r) => setTimeout(r, 5)), join = async () => { const [host, far] = pair(), p = g.add(host); p.catch(() => {}); far.send({ hello: 1, offer: 1e999 }); far.pipe.send('{"hello":1,"offer":1e999}'); await wait(); assert.ok(!g.helpers.some((h: any) => h.link === host)); far.send({ hello: 1, offer: 5 }); return { h: await p, far }; };
  const a = await join(), b = await join(), c = await join(); g.line = [a.h, b.h]; let state = "waiting";
  const run = () => { state = "waiting"; g.job(a.h, b.h, {}, null).then(() => (state = "done"), () => (state = "failed")); return g.jobCount; };
  let id = run(); c.far.send({ failed: id }); c.far.send({ finished: id }); c.far.send({ lost: 1 }); a.far.send({ finished: id }); await wait(); assert.equal(state, "waiting");
  b.far.send({ finished: id }); await wait(); assert.equal(state, "done");
  id = run(); a.far.send({ failed: id }); await wait(); assert.equal(state, "failed");
});
