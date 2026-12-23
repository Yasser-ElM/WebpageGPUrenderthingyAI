import { test } from "node:test";
import assert from "node:assert/strict";
const load = (f: string) => import(new URL(`../../web/split/${f}.js`, import.meta.url).href);
const { planSplit } = await load("plan"), { fromHalf, toHalf, toGpu, readRow, gpuFormat } = await load("quant"), { Link, LeftError } = await load("link"), { Tokenizer } = await load("tokenizer"), { Group } = await load("group"), { ceiling, probe } = await load("measure"), { GGML, openModel, readAll } = await load("gguf");

test("shares out every layer once, in order, by how much each computer can hold", () => {
  const layers = new Array(30).fill(10);
  assert.deepEqual(planSplit(layers, [200, 200]), [{ from: 0, to: 15 }, { from: 15, to: 30 }]);
  assert.deepEqual(planSplit(layers, [100, 200]), [{ from: 0, to: 10 }, { from: 10, to: 30 }]);
  for (let i = 0; i < 300; i++) {
    const offers = Array.from({ length: 1 + (i % 6) }, (_, j) => 25 + ((i * 37 + j * 91) % 200)), p = planSplit(layers, offers, { hostExtra: 15, working: 5 });
    const room = offers.map((o, j) => Math.max(0, Math.floor((o - 5 - (j ? 0 : 15)) / 10)));
    if (!Array.isArray(p)) { assert.ok(room.reduce((a, b) => a + b, 0) < 30); continue; }
    let at = 0; p.forEach((x: { from: number; to: number }, j: number) => { assert.equal(x.from, at); assert.ok(x.to >= x.from && x.to - x.from <= room[j]); at = x.to; }); assert.equal(at, 30);
  }
});
test("everyone gets layers by how fast they are, but never more than they can hold", () => {
  const layers = new Array(30).fill(10), n = (rooms: number[], speeds: any[] = [], more = {}) => planSplit(layers, rooms, { speeds, ...more }).map((p: any) => p.to - p.from);
  assert.deepEqual(n([1000], [20]), [30], "alone, one computer takes the full load"); assert.deepEqual(n([1000, 1000], [20, 10]), [20, 10]); assert.deepEqual(n([1000, 1000, 1000], [20, 10, 30]), [10, 5, 15], "one more joins");
  assert.deepEqual(n([100, 1000], [90, 10]), [10, 20], "the fast one is full"); assert.deepEqual(n([1000, 1000], [10, 10], { hostExtra: 100 }), [10, 20], "picking the words counts as work");
  assert.deepEqual(n([100, 200], [90, undefined]), [10, 20], "a speed is missing, so memory decides");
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

/** The number formats, decoded one weight at a time straight from their description. Slow, but easy to check by eye. */
const plainly: Record<string, (v: DataView, i: number) => number> = {
  Q4_0: (v, i) => { const at = (i >> 5) * 18, j = i & 31, q = v.getUint8(at + 2 + (j & 15)); return fromHalf(v.getUint16(at, true)) * ((j < 16 ? q & 15 : q >> 4) - 8); },
  Q4_1: (v, i) => { const at = (i >> 5) * 20, j = i & 31, q = v.getUint8(at + 4 + (j & 15)); return fromHalf(v.getUint16(at, true)) * (j < 16 ? q & 15 : q >> 4) + fromHalf(v.getUint16(at + 2, true)); },
  Q8_0: (v, i) => { const at = (i >> 5) * 34; return fromHalf(v.getUint16(at, true)) * v.getInt8(at + 2 + (i & 31)); },
  Q4_K: (v, i) => {
    const at = (i >> 8) * 144, b = (i & 255) >> 5, j = i & 31, k = (n: number) => v.getUint8(at + 4 + n), q = v.getUint8(at + 16 + (b >> 1) * 32 + j);
    const scale = b < 4 ? k(b) & 63 : (k(b + 4) & 15) | ((k(b - 4) >> 6) << 4), low = b < 4 ? k(4 + b) & 63 : (k(b + 4) >> 4) | ((k(b) >> 6) << 4);
    return fromHalf(v.getUint16(at, true)) * scale * (b & 1 ? q >> 4 : q & 15) - fromHalf(v.getUint16(at + 2, true)) * low;
  },
  Q6_K: (v, i) => { const at = (i >> 8) * 210, j = i & 255, r = j & 127, h = j >> 7, low = (v.getUint8(at + h * 64 + (r & 63)) >> (r >> 6 ? 4 : 0)) & 15, high = (v.getUint8(at + 128 + h * 32 + (r & 31)) >> ((r >> 5) * 2)) & 3; return fromHalf(v.getUint16(at + 208, true)) * v.getInt8(at + 192 + (j >> 4)) * ((low | (high << 4)) - 32); },
};
test("weights in every packed format come out as the numbers the format describes", () => {
  const heads: Record<string, number[]> = { Q4_0: [0], Q4_1: [0, 2], Q8_0: [0], Q4_K: [0, 2], Q6_K: [208] }, cols = 256, rows = 40;
  for (const [type, g] of Object.entries(GGML) as [string, any][]) {
    if (!plainly[g.name]) continue; const buf = new Uint8Array(((cols * rows) / g.block) * g.bytes).map((_, i) => (i * 2654435761) >>> 24), v = new DataView(buf.buffer);
    for (let at = 0, n = 1; at < buf.length; at += g.bytes) for (const h of heads[g.name]) v.setUint16(at + h, toHalf(0.001 * (1 + (n++ % 13))), true); // sensible scales
    const data = toGpu({ name: "t", cols, rows, type: +type }, buf.buffer), row = new Float32Array(cols);
    for (let r = 0; r < rows; r++) {
      const want = Array.from({ length: cols }, (_, i) => plainly[g.name](v, r * cols + i)); readRow(gpuFormat(+type), data, cols, r, row, 0);
      for (let b = 0; b < cols; b += 32) { const most = Math.max(...want.slice(b, b + 32).map(Math.abs)), slack = g.name === "Q6_K" ? most / 127 / 2 + 1e-6 : most * 2e-3 + 1e-6; for (let i = b; i < b + 32; i++) assert.ok(Math.abs(row[i] - want[i]) <= slack, `${g.name} row ${r} number ${i}: ${row[i]} instead of ${want[i]}`); }
    }
  }
});
test("reads a model's pieces a few at a time, in order, without filling the memory", async () => {
  const MB = 2 ** 20, sizes = [1, 1, 1, 1, 1, 1, 50, 50, 100, 1, 1], tensors = sizes.map((n, i) => ({ name: `t${i}`, offset: i, bytes: n * MB })); let now = 0, most = 0, bytes = 0, mostBytes = 0; const seen: string[] = [];
  const source = { async read(offset: number, n: number) { most = Math.max(most, ++now); bytes += n; if (now > 1) mostBytes = Math.max(mostBytes, bytes); await new Promise((r) => setTimeout(r, (offset * 7) % 5)); now--; bytes -= n; return offset; } };
  for await (const [t, b] of readAll(source, tensors)) { assert.equal(b, t.offset); seen.push(t.name); } assert.deepEqual(seen, tensors.map((t) => t.name)); assert.ok(most > 1 && most <= 4, `${most} at once`); assert.ok(mostBytes <= 64 * MB);
  // One failed piece ends it, and the ones behind it are called off.
  let stopped = 0; const bad = { read: (offset: number, _n: number, _f: unknown, signal: AbortSignal) => offset === 1 ? Promise.reject(new Error("no luck")) : offset < 1 ? Promise.resolve(0) : new Promise((_, no) => signal.addEventListener("abort", () => { stopped++; no(signal.reason); })) };
  await assert.rejects(async () => { for await (const _ of readAll(bad, tensors)); }, /no luck/); assert.ok(stopped >= 1);
  const quit = new AbortController(); quit.abort(new Error("left")); await assert.rejects(async () => { for await (const _ of readAll(source, tensors, undefined, quit.signal)); }, /left/);
});
test("a long header is fetched piece by piece, never the same bytes twice", async () => {
  const parts: Buffer[] = [], u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); }, u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); }, str = (s: string) => { u64(s.length); parts.push(Buffer.from(s)); };
  parts.push(Buffer.from("GGUF")); u32(3); u64(1); u64(3); str("long"); u32(8); str("x".repeat(9 << 20)); str("general.architecture"); u32(8); str("llama"); str("llama.block_count"); u32(4); u32(7); str("token_embd.weight"); u32(2); u64(32); u64(5); u32(0); u64(0);
  const file = Buffer.concat([...parts, Buffer.alloc(20 << 20)]), asked: number[][] = [], m = await openModel({ async read(o: number, n: number) { asked.push([o, n]); return new Uint8Array(file.subarray(o, o + n)).buffer; } });
  assert.equal(m.cfg.layers, 7); assert.equal(m.cfg.vocab, 5); let end = 0; for (const [o, n] of asked) { assert.equal(o, end); end += n; }
  await assert.rejects(openModel({ async read(o: number, n: number) { return new Uint8Array(file.subarray(o, Math.min(o + n, 1 << 20))).buffer; } }), /cut short/);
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
