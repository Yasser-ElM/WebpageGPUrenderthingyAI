// Runs a group of layers of a language model on the graphics card. One Stage = one computer's share of the model.
// The maths below is WGSL, the language WebGPU runs on the graphics card.
import { readAll } from "./gguf.js";
import { gpuBytes, gpuFormat, readRow, toFloats, toGpu } from "./quant.js";

/** Most words handled in one go while reading a prompt. */
export const BATCH = 32;

// The screen and every other app share the graphics card, and it finishes one job before it looks at the next.
// So the work is cut into jobs of about this many milliseconds, or the whole computer stutters.
const SMOOTH_MS = 10, FAST_MS = 50, QUEUE = 4;
/** While reading a prompt, each piece of the weights is fetched once and used for this many words. */
const WIDE = 8;
/** Rows of weights stored side by side. See Stage.arrange. */
const LANES = 64;

export async function openGpu() {
  if (!globalThis.navigator?.gpu) throw new Error(globalThis.isSecureContext === false ? "WebGPU needs https:// or localhost" : "This browser doesn't have WebGPU. Try the latest Chrome or Edge on a computer.");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("No usable graphics card was found");
  const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
  const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
  const { vendor, architecture, description } = adapter.info ?? {};
  // SwiftShader is Chrome's stand-in that does the graphics card's work on the processor.
  return { device, vendor, name: [vendor, architecture, description].filter(Boolean).join(" ") || "unknown graphics card", software: !!adapter.info?.isFallbackAdapter || /swiftshader|llvmpipe/i.test(`${architecture} ${description}`) };
}

const HEAD = `struct U { T: u32, P: u32 }  // T: words in this batch, P: words already in memory
@group(0) @binding(0) var<uniform> u: U;
`;

/**
 * output = weights x input, for every word in the batch. Weights stay compressed and are unpacked as they are read.
 * There are two ways to do it, and which is faster depends on the graphics card, so Stage.tune times both:
 *   float: exact input numbers.
 *   int:   input rounded to 8 bits by `pack` first, then multiplied 4 at a time with whole numbers.
 * One row of weights per thread. All the threads read the same column, so what they read lies next to each other.
 * `wide` = words per group: 1 while writing, WIDE while reading a prompt.
 */
const matmul = (math, fmt, rows, cols, bias, wide) => {
  const n = cols / 32, q4 = fmt === "q4", int = math === "int", xyzw = ["x", "y", "z", "w"], M = "0x0f0f0f0fu", tall = Math.ceil(rows / LANES) * LANES;
  // The 32 weights of a block, as 8 groups of 4.
  const four = (i) => q4 ? (i < 4 ? `d.${xyzw[i]} & ${M}` : `(d.${xyzw[i - 4]} >> 4u) & ${M}`) : `${i < 4 ? "d" : "e"}.${xyzw[i % 4]}`;
  const each = (count, f, join = " ") => Array.from({ length: count }, (_, i) => f(i)).join(join), all = (f) => each(8, f, " + ");
  return `${HEAD}
@group(0) @binding(1) var<storage, read> W: array<vec4u>;
@group(0) @binding(2) var<storage, read> x: array<${int ? "vec4u" : "vec4f"}>;
@group(0) @binding(3) var<storage, read_write> y: array<f32>;
${bias ? "@group(0) @binding(4) var<storage, read> bias: array<f32>;" : ""}
@compute @workgroup_size(${wide > 1 ? 32 : 64}) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${rows}u || g.y * ${wide}u >= u.T) { return; }
  let lane = g.x % ${LANES}u; let group = g.x / ${LANES}u;
  var at = group * ${n * (q4 ? 1 : 2) * LANES}u + lane; var b = group * ${n * LANES}u + lane; var i = 0u;
  ${each(wide, (w) => `var s${w} = 0.0; let x${w} = (g.y * ${wide}u + ${w}u) * ${n * (int ? 3 : 8)}u;`)}
  for (var j = 0u; j < ${n}u; j++) {
    let d = W[at]; at += ${LANES}u; ${q4 ? "" : `let e = W[at]; at += ${LANES}u;`}
    let c = W[${tall * n * (q4 ? 1 : 2)}u + (b >> 2u)][b & 3u]; b += ${LANES}u;
    ${q4 ? "let m = unpack2x16float(c);" : "let m = bitcast<f32>(c);"}
    ${each(8, (k) => int ? `let w${k} = ${four(k)};` : `let w${k} = vec4f(${q4 ? "unpack4xU8" : "unpack4xI8"}(${four(k)}));`)}
${each(wide, (w) => int ? `    { let h = bitcast<vec4f>(x[x${w} + i]); let p = x[x${w} + i + 1u]; let q = x[x${w} + i + 2u];
      let t = f32(${all((k) => `dot4I8Packed(w${k}, ${k < 4 ? "p" : "q"}.${xyzw[k % 4]})`)}); s${w} += ${q4 ? "m.x * h.x * t + m.y * h.y" : "m * h.x * t"}; }`
  : `    { ${each(8, (k) => `let v${k} = x[x${w} + i + ${k}u];`)}
      let t = ${all((k) => `dot(w${k}, v${k})`)}; s${w} += ${q4 ? `m.x * t + m.y * dot(${all((k) => `v${k}`)}, vec4f(1.0))` : "m * t"}; }`, "\n")}
    i += ${int ? 3 : 8}u;
  }
  ${each(wide, (w) => `y[(g.y * ${wide}u + ${w}u) * ${rows}u + g.x] = s${w}${bias ? " + bias[g.x]" : ""};`)}
}`;
};

/** Reorders weights, `per` numbers a row: from one row after the other to LANES rows side by side. */
const interleave = (type, per) => `
@group(0) @binding(1) var<storage, read> a: array<${type}>;
@group(0) @binding(2) var<storage, read_write> b: array<${type}>;
@compute @workgroup_size(${LANES}) fn main(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) id: vec3u) {
  b[(id.y * ${per}u + id.x) * ${LANES}u + l] = a[(id.y * ${LANES}u + l) * ${per}u + id.x];
}`;

/** Rounds numbers to 8 bits, 32 at a time: [scale, sum of the rounded numbers], then the 32 numbers. */
const pack = (cols) => `${HEAD}
@group(0) @binding(1) var<storage, read> x: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> z: array<vec4u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  let b = g.x; if (b >= u.T * ${cols / 32}u) { return; }
  var m = vec4f(); for (var i = 0u; i < 8u; i++) { m = max(m, abs(x[b * 8u + i])); }
  let top = max(max(m.x, m.y), max(m.z, m.w)); let k = select(0.0, 127.0 / top, top > 0.0);
  var o: array<u32, 8>; var sum = vec4i();
  for (var i = 0u; i < 8u; i++) { let v = vec4i(round(x[b * 8u + i] * k)); sum += v; o[i] = pack4xI8(v); }
  let scale = top / 127.0;
  z[b * 3u] = vec4u(bitcast<u32>(scale), bitcast<u32>(scale * f32(sum.x + sum.y + sum.z + sum.w)), 0u, 0u);
  z[b * 3u + 1u] = vec4u(o[0], o[1], o[2], o[3]); z[b * 3u + 2u] = vec4u(o[4], o[5], o[6], o[7]);
}`;

// A chat's memory holds two lists per word, both as 16-bit numbers to halve the space. Each is laid out the way it is read:
// `score` compares 64 words at once, so their keys lie side by side. `gather` adds up whole values, so each value is in one piece.
const keyAt = (c) => `((pos / 64u) * ${c.kvHeads}u + head) * ${c.headDim * 16}u + e * 64u + pos % 64u`;
const valueAt = (c) => `(pos * ${c.kvHeads}u + head) * ${c.headDim / 4}u + e`;
/** Adds these words to a chat's memory. */
const store = (c, where) => `${HEAD}
@group(0) @binding(1) var<storage, read> x: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> m: array<vec2u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= u.T * ${(c.kvHeads * c.headDim) / 4}u) { return; }
  let e = g.x % ${c.headDim / 4}u; let row = g.x / ${c.headDim / 4}u; let head = row % ${c.kvHeads}u; let pos = u.P + row / ${c.kvHeads}u; let v = x[g.x];
  m[${where(c)}] = vec2u(pack2x16float(v.xy), pack2x16float(v.zw));
}`;
const HALVES = "fn full(a: vec2u) -> vec4f { return vec4f(unpack2x16float(a.x), unpack2x16float(a.y)); }";

/** Rescales each group of n numbers to a standard size (RMS norm). */
const norm = (n, eps, inPlace) => `${HEAD}
@group(0) @binding(1) var<storage, read> w: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> y: array<vec4f>;
${inPlace ? "" : "@group(0) @binding(3) var<storage, read> x: array<vec4f>;"}
var<workgroup> part: array<f32, 64>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) id: vec3u) {
  let at = id.x * ${n / 4}u; var s = 0.0;
  for (var i = l; i < ${n / 4}u; i += 64u) { let v = ${inPlace ? "y" : "x"}[at + i]; s += dot(v, v); }
  part[l] = s; workgroupBarrier();
  var sum = 0.0; for (var i = 0u; i < 64u; i++) { sum += part[i]; }
  let k = inverseSqrt(sum / ${n}.0 + ${eps});
  workgroupBarrier();
  for (var i = l; i < ${n / 4}u; i += 64u) { y[at + i] = ${inPlace ? "y" : "x"}[at + i] * k * w[i]; }
}`;

/** Marks each word's position by rotating pairs of numbers (rotary position embedding). */
const rope = (heads, hd, paired) => `${HEAD}
@group(0) @binding(1) var<storage, read> table: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> x: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= u.T * ${(heads * hd) / 2}u) { return; }
  let i = g.x % ${hd / 2}u; let row = g.x / ${hd / 2}u; let at = row * ${hd}u;
  let a = at + ${paired ? "2u * i" : "i"}; let b = ${paired ? "a + 1u" : `a + ${hd / 2}u`};
  let r = table[(u.P + row / ${heads}u) * ${hd / 2}u + i]; let p = x[a]; let q = x[b];
  x[a] = p * r.x - q * r.y; x[b] = p * r.y + q * r.x;
}`;

/** How relevant is each earlier word to this one? Several heads look at the same keys, so they are done together. */
const score = (c, ctx) => {
  const each = (f) => Array.from({ length: c.heads / c.kvHeads }, (_, i) => f(i)).join(" ");
  return `${HEAD}
@group(0) @binding(1) var<storage, read> q: array<vec4f>;
@group(0) @binding(2) var<storage, read> k: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> s: array<f32>;
${HALVES}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  let pos = g.x; if (pos > u.P + g.y) { return; }
  let head = g.z; let row = g.y * ${c.heads}u + head * ${c.heads / c.kvHeads}u; ${each((i) => `var d${i} = 0.0;`)}
  for (var e = 0u; e < ${c.headDim / 4}u; e++) { let v = full(k[${keyAt(c)}]); ${each((i) => `d${i} += dot(q[(row + ${i}u) * ${c.headDim / 4}u + e], v);`)} }
  ${each((i) => `s[(row + ${i}u) * ${ctx}u + pos] = d${i} * ${1 / Math.sqrt(c.headDim)};`)}
}`;
};

/** Turns scores into shares that add up to 1. */
const softmax = (c, ctx) => `${HEAD}
@group(0) @binding(1) var<storage, read_write> s: array<f32>;
var<workgroup> part: array<f32, 64>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) id: vec3u) {
  let at = (id.x * ${c.heads}u + id.y) * ${ctx}u; let n = u.P + id.x + 1u;
  var m = -1e30; for (var i = l; i < n; i += 64u) { m = max(m, s[at + i]); }
  part[l] = m; workgroupBarrier();
  for (var i = 0u; i < 64u; i++) { m = max(m, part[i]); }
  workgroupBarrier();
  var e = 0.0; for (var i = l; i < n; i += 64u) { let v = exp(s[at + i] - m); s[at + i] = v; e += v; }
  part[l] = e; workgroupBarrier();
  var sum = 0.0; for (var i = 0u; i < 64u; i++) { sum += part[i]; }
  for (var i = l; i < n; i += 64u) { s[at + i] /= sum; }
}`;

/** Mixes in information from the earlier words, using those shares. Several teams each add up some of the words, then the sums are added. */
const gather = (c, ctx) => {
  const n = c.headDim / 4, teams = Math.max(1, Math.min(8, Math.floor(256 / n)));
  return `${HEAD}
@group(0) @binding(1) var<storage, read> s: array<f32>;
@group(0) @binding(2) var<storage, read> v: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> y: array<vec4f>;
${HALVES}
var<workgroup> part: array<vec4f, ${n * teams}>;
@compute @workgroup_size(${n * teams}) fn main(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) id: vec3u) {
  let row = id.x * ${c.heads}u + id.y; let head = id.y / ${c.heads / c.kvHeads}u; let e = l % ${n}u; var o = vec4f();
  for (var pos = l / ${n}u; pos <= u.P + id.x; pos += ${teams}u) { o += s[row * ${ctx}u + pos] * full(v[${valueAt(c)}]); }
  part[l] = o; workgroupBarrier();
  if (l < ${n}u) { for (var i = 1u; i < ${teams}u; i++) { o += part[l + i * ${n}u]; } y[row * ${n}u + l] = o; }
}`;
};

const elementwise = (n, line) => `${HEAD}
@group(0) @binding(1) var<storage, read> b: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> a: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { let i = g.x; if (i < u.T * ${n / 4}u) { ${line} } }`;

const widest = (c) => Math.max(c.dim, c.ffn, c.heads * c.headDim);
/** Graphics memory needed besides the weights: working space, and each layer's memory of one chat. */
export function memoryNeeds(c, ctx) {
  const perWord = 2 * c.dim + 2 * c.heads * c.headDim + 2 * c.kvHeads * c.headDim + 2 * c.ffn + c.heads * ctx + (widest(c) * 3) / 8;
  return { working: perWord * BATCH * 4 + ctx * c.headDim * 4, chatPerLayer: 2 * ctx * c.kvHeads * c.headDim * 2 };
}
/** Everything a layer needs, by layer. */
export function layerBytes(model, ctx, chats = 1) {
  const out = new Array(model.cfg.layers).fill(memoryNeeds(model.cfg, ctx).chatPerLayer * chats);
  for (const t of model.tensors.values()) { const m = /^blk\.(\d+)\./.exec(t.name); if (m) out[m[1]] += t.rows > 1 ? gpuBytes(t) : t.cols * 4; }
  return out;
}
export const headBytes = (model) => gpuBytes(model.tensors.get("output.weight") ?? model.tensors.get("token_embd.weight"));

const outOfMemory = () => Object.assign(new Error("A graphics card ran out of memory, so that computer will get a smaller part. Try again."), { oom: true });
/** The pieces of the file that layers from to to need. The Host also needs the word list and the word picker. */
const tensorsFor = (model, { from, to, host }) => [...model.tensors.values()].filter((t) => { const m = /^blk\.(\d+)\./.exec(t.name); return m ? +m[1] >= from && +m[1] < to : host; });
/** Puts those pieces in the browser's cache, so a Stage can load them quickly later. */
export async function download(model, part, signal) { for await (const _ of readAll(model.source, tensorsFor(model, part), undefined, signal)); }

export class Stage {
  /** Holds layers from (included) to to (not included), and remembers `chats` separate chats. math: "float" or "int" skips the speed test. The Host's stage also has the word list and the word picker. */
  constructor(device, model, { from, to, ctx, host = false, smooth = true, chats = 1, math = null }) {
    Object.assign(this, { device, model, from, to, ctx, host, smooth, chats, math, speeds: null, cost: [0, 0], jobSize: 0, layers: [], buffers: [], memory: [], got: {}, pipelines: new Map() });
    const S = GPUBufferUsage.STORAGE, IN = GPUBufferUsage.COPY_DST, OUT = GPUBufferUsage.COPY_SRC, c = model.cfg;
    const b = (n, usage = S) => this.buffer(n * 4, usage);
    this.u = this.buffer(16, GPUBufferUsage.UNIFORM | IN);
    this.x = b(BATCH * c.dim, S | IN | OUT); this.h = b(BATCH * c.dim);
    this.q = b(BATCH * c.heads * c.headDim); this.k = b(BATCH * c.kvHeads * c.headDim); this.v = b(BATCH * c.kvHeads * c.headDim);
    this.s = b(BATCH * c.heads * ctx); this.a = b(BATCH * c.heads * c.headDim); this.f = b(BATCH * c.ffn); this.g = b(BATCH * c.ffn); this.z = b((BATCH * widest(c) * 3) / 8);
    this.read = this.buffer(Math.max(BATCH * c.dim, host ? c.vocab : 0) * 4, GPUBufferUsage.MAP_READ | IN);
    const table = new Float32Array(ctx * c.headDim), half = c.headDim / 2;
    for (let p = 0; p < ctx; p++) for (let i = 0; i < half; i++) { const r = p * c.ropeBase ** (-i / half); table[(p * half + i) * 2] = Math.cos(r); table[(p * half + i) * 2 + 1] = Math.sin(r); }
    this.table = this.upload(table);
  }

  buffer(size, usage) {
    const max = this.device.limits.maxStorageBufferBindingSize;
    if (size > max) throw new Error(`One piece of this model needs ${(size / 2 ** 20).toFixed(0)} MB, but this graphics card allows ${(max / 2 ** 20).toFixed(0)} MB per piece`);
    const b = this.device.createBuffer({ size: Math.ceil(size / 16) * 16, usage }); this.buffers.push(b); return b;
  }
  upload(data) { const b = this.buffer(data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST); this.device.queue.writeBuffer(b, 0, data); return b; }

  /** One GPU operation, ready to run: its program, the memory it uses, and how many groups to start. */
  op(code, buffers, groups) {
    let p = this.pipelines.get(code);
    if (!p) this.pipelines.set(code, p = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } }));
    // Programs that don't use T or P have no slot 0. A buffer can also be {buffer, offset, size}, a part of one.
    const entries = buffers.map((b, i) => ({ binding: i + 1, resource: b.buffer ? b : { buffer: b } }));
    if (/u\.[TP]/.test(code)) entries.unshift({ binding: 0, resource: { buffer: this.u } });
    return { p, bind: this.device.createBindGroup({ layout: p.getBindGroupLayout(0), entries }), groups };
  }

  /** Downloads this stage's tensors and nothing else. onProgress(bytesDone, bytesTotal) */
  async load(onProgress, signal) {
    const { cfg: c, source } = this.model, wanted = tensorsFor(this.model, this);
    const total = wanted.reduce((n, t) => n + t.bytes, 0); let done = 0; const got = this.got = {};
    this.device.pushErrorScope("out-of-memory"); this.device.pushErrorScope("validation");
    try {
      for await (const [t, raw] of readAll(source, wanted, (n) => onProgress?.(done += n, total), signal)) {
        if (t.rows === 1) { got[t.name] = { buf: this.upload(toFloats(t, raw)) }; continue; }
        const data = toGpu(t, raw), e = got[t.name] = { fmt: gpuFormat(t.type), rows: t.rows, cols: t.cols };
        if (t.name === "token_embd.weight") this.words = { ...e, data };
        if (t.name === "token_embd.weight" && !c.tied) continue;
        e.bytes = gpuBytes(t); e.buf = this.buffer(e.bytes, GPUBufferUsage.STORAGE); await this.arrange(e, data);
      }
      if (this.arriving) { this.free([this.arriving]); this.arriving = null; }
      if (this.math !== "int" && this.math !== "float") await this.tune(got[`blk.${this.from}.ffn_down.weight`] ?? got["output.weight"] ?? got["token_embd.weight"]);
      const heavy = wanted.filter((t) => t.rows > 1 && t.name.startsWith("blk.")).reduce((n, t) => n + gpuBytes(t), 0) / Math.max(1, this.to - this.from);
      if (this.speeds) this.cost = [0, 1].map(() => (heavy / 1e6 / this.speeds[this.math]) * 1.2 || 0); // a first guess, so even the first job is the right size
      this.build();
      if (this.host) this.buildHead(got);
    } finally {
      const bad = await this.device.popErrorScope(), oom = await this.device.popErrorScope();
      if (oom) throw outOfMemory();
      if (bad) throw new Error("The graphics card refused the model: " + bad.message);
    }
    return this;
  }

  /**
   * Puts weights on the graphics card with LANES rows side by side: the first 16 bytes of 64 rows, then the next 16 bytes of
   * those rows, and so on. 64 threads work on 64 rows at once, so together they read one long stretch of memory. With one row
   * after the other, each thread would read somewhere else, and the card spends most of its time waiting for memory.
   */
  async arrange({ buf, fmt, rows, cols }, data) {
    const { queue } = this.device, n = cols / 32, per = fmt === "q4" ? n : 2 * n, sets = Math.ceil(rows / LANES);
    // The numbers, 16 bytes at a time, then the scales, 4 bytes at a time.
    for (const [type, width, count, from, to] of [["vec4u", 4, per, 0, 0], ["u32", 1, n, rows * per * 4, sets * LANES * per * 4]]) {
      const set = LANES * count * width, most = Math.max(1, Math.floor((4 << 20) / set)); // words in 64 rows, and how many such sets make 16 MB
      for (let i = 0; i < sets; i += most) {
        const now = Math.min(most, sets - i), at = from + i * set, a = this.arriving ??= this.buffer(16 << 20, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        queue.writeBuffer(a, 0, data, at, Math.min(now * set, from + rows * count * width - at));
        const e = this.device.createCommandEncoder(); dispatch(e, [this.op(interleave(type, count), [a, { buffer: buf, offset: (to + i * set) * 4, size: now * set * 4 }], () => [count, now])], 1, 0);
        queue.submit([e.finish()]); await queue.onSubmittedWorkDone();
      }
    }
  }
  free(bs) { const gone = new Set(bs); for (const b of gone) b.destroy(); this.buffers = this.buffers.filter((b) => !gone.has(b)); }

  /**
   * Keeps only some of the layers it has, with nothing to load, and starts every chat's memory afresh.
   * False means it doesn't have them all, and nothing has changed.
   */
  async refit({ from, to, chats }) {
    if (from === this.from && to === this.to && chats === this.chats) return true;
    if (from < this.from || to > this.to || from >= to) return false;
    const out = Object.keys(this.got).filter((n) => { const m = /^blk\.(\d+)\./.exec(n); return m && (+m[1] < from || +m[1] >= to); });
    this.free([...this.memory, ...out.map((n) => this.got[n].buf)]); for (const n of out) delete this.got[n];
    this.memory = []; Object.assign(this, { from, to, chats }); this.device.pushErrorScope("out-of-memory"); this.build();
    if (await this.device.popErrorScope()) throw outOfMemory(); return true;
  }
  build() { this.layers = []; for (let i = this.from; i < this.to; i++) this.layers.push(this.layer((n) => this.got[`blk.${i}.${n}`])); }

  /** One line for the speed details on the page. */
  about() {
    const s = this.speeds, f = (x) => x.toFixed(x < 10 ? 1 : 0);
    return `${this.math} maths${s ? ` (reads weights at ${f(s[this.math])} GB/s, the other way ${f(s[this.math === "int" ? "float" : "int"])} GB/s)` : ""}, ${(this.buffers.reduce((n, b) => n + b.size, 0) / 2 ** 30).toFixed(2)} GB in use, ${this.chats} chat memor${this.chats === 1 ? "y" : "ies"}`;
  }

  /** Times both ways of multiplying on this graphics card, with real weights, and keeps the faster one. */
  async tune(w) {
    const { queue } = this.device, total = {}; this.speeds = {};
    const time = async (ops, n, T) => { const e = this.device.createCommandEncoder(); for (let i = 0; i < n; i++) dispatch(e, ops, T, 0); const t = performance.now(); queue.submit([e.finish()]); await queue.onSubmittedWorkDone(); return performance.now() - t; };
    for (const math of ["float", "int"]) {
      total[math] = 0;
      for (const T of [1, WIDE]) { // writing goes one word at a time, reading a prompt WIDE at a time
        queue.writeBuffer(this.u, 0, new Uint32Array([T, 0]));
        const ops = [...this.pack(this.f, w.cols, math), this.mul(w, this.f, this.g, null, undefined, math)]; await time(ops, 1, T); // the first run also builds the program
        let n = 1, ms; while ((ms = await time(ops, n, T)) < 25 && n < 4096) n *= 2;
        ms = Math.max(Math.min(ms, await time(ops, n, T)), 0.01) / n; total[math] += ms;
        if (T === 1) this.speeds[math] = w.bytes / 1e6 / ms; // GB of weights a second
      }
    }
    this.math = total.int < total.float ? "int" : "float";
  }

  /** Rounds an input to 8 bits when whole-number maths is in use. */
  pack(x, cols, math = this.math, rows) { return math === "int" ? [this.op(pack(cols), [x, this.z], rows ?? ((T) => [Math.ceil((T * cols) / 2048)]))] : []; }
  mul(w, x, y, bias, rows = (T) => T, math = this.math) {
    const bufs = [w.buf, math === "int" ? this.z : x, y, ...(bias ? [bias.buf] : [])], code = (wide) => matmul(math, w.fmt, w.rows, w.cols, !!bias, wide);
    return { ...this.op(code(1), bufs, (T) => [Math.ceil(w.rows / 64), rows(T)]), many: this.op(code(WIDE), bufs, (T) => [Math.ceil(w.rows / 32), Math.ceil(T / WIDE)]) };
  }

  layer(t) {
    const c = this.model.cfg, { heads: H, kvHeads: K, headDim: D } = c;
    const memory = Array.from({ length: this.chats }, () => ({ k: this.buffer(this.ctx * K * D * 2, GPUBufferUsage.STORAGE), v: this.buffer(this.ctx * K * D * 2, GPUBufferUsage.STORAGE) })), eps = c.eps.toExponential();
    this.memory.push(...memory.flatMap((m) => [m.k, m.v]));
    const each = (n) => (T) => [Math.ceil((T * n) / 256)], add = "a[i] += b[i];";
    const make = [
      this.op(norm(c.dim, eps), [t("attn_norm.weight").buf, this.h, this.x], (T) => [T]),
      ...this.pack(this.h, c.dim), this.mul(t("attn_q.weight"), this.h, this.q, t("attn_q.bias")), this.mul(t("attn_k.weight"), this.h, this.k, t("attn_k.bias")), this.mul(t("attn_v.weight"), this.h, this.v, t("attn_v.bias")),
      ...(c.qkNorm ? [this.op(norm(D, eps, true), [t("attn_q_norm.weight").buf, this.q], (T) => [T * H]), this.op(norm(D, eps, true), [t("attn_k_norm.weight").buf, this.k], (T) => [T * K])] : []),
      this.op(rope(H, D, c.pairedRope), [this.table, this.q], (T) => [Math.ceil((T * H * D) / 128)]), this.op(rope(K, D, c.pairedRope), [this.table, this.k], (T) => [Math.ceil((T * K * D) / 128)]),
    ];
    // Each chat has its own memory, so these steps can only ever look at one chat's words.
    const look = memory.map((m) => [
      this.op(store(c, keyAt), [this.k, m.k], each(K * D)), this.op(store(c, valueAt), [this.v, m.v], each(K * D)),
      this.op(score(c, this.ctx), [this.q, m.k, this.s], (T, P) => [Math.ceil((P + T) / 64), T, K]),
      this.op(softmax(c, this.ctx), [this.s], (T) => [T, H]),
      this.op(gather(c, this.ctx), [this.s, m.v, this.a], (T) => [T, H]),
    ]);
    const rest = [
      ...this.pack(this.a, H * D), this.mul(t("attn_output.weight"), this.a, this.h), this.op(elementwise(c.dim, add), [this.h, this.x], each(c.dim)),
      this.op(norm(c.dim, eps), [t("ffn_norm.weight").buf, this.h, this.x], (T) => [T]),
      ...this.pack(this.h, c.dim), this.mul(t("ffn_gate.weight"), this.h, this.g), this.mul(t("ffn_up.weight"), this.h, this.f),
      this.op(elementwise(c.ffn, "let g = b[i]; a[i] *= g / (1.0 + exp(-g));"), [this.g, this.f], each(c.ffn)),
      ...this.pack(this.f, c.ffn), this.mul(t("ffn_down.weight"), this.f, this.h), this.op(elementwise(c.dim, add), [this.h, this.x], each(c.dim)),
    ];
    return look.map((l) => [...make, ...l, ...rest]); // one list of steps per chat
  }

  buildHead(got) {
    const c = this.model.cfg, S = GPUBufferUsage.STORAGE, out = got["output.weight"] ?? got["token_embd.weight"];
    this.last = this.buffer(c.dim * 4, S | GPUBufferUsage.COPY_DST); const n = this.buffer(c.dim * 4, S);
    this.logits = this.buffer(c.vocab * 4, S | GPUBufferUsage.COPY_SRC);
    this.head = [this.op(norm(c.dim, c.eps.toExponential()), [got["output_norm.weight"].buf, n, this.last], () => [1]), ...this.pack(n, c.dim, this.math, () => [Math.ceil(c.dim / 2048)]), this.mul(out, n, this.logits, null, () => 1)];
  }

  /** Looks up the starting numbers for each word. */
  embed(ids) {
    const d = this.model.cfg.dim, out = new Float32Array(ids.length * d), w = this.words;
    ids.forEach((id, i) => readRow(w.fmt, w.data, d, id, out, i * d)); return out;
  }

  /**
   * Runs these layers over a batch of words. P = how many words came before in this chat.
   * Returns the numbers for all words, or for want = "last" just the last word's, or for "scores" the next word's scores.
   */
  async run(x, P, want = "all", chat = 0) {
    const { model: { cfg: c }, device: { queue } } = this, d = c.dim, T = x.length / d;
    if (!Number.isInteger(T) || T < 1 || T > BATCH || !Number.isInteger(P) || P < 0 || P + T > this.ctx || !(Number.isInteger(chat) && chat >= 0 && chat < this.chats)) throw new Error("Bad batch");
    if (!this.layers.length) return want === "all" ? x : want === "last" ? x.slice(-d) : this.pick(x.slice(-d));
    const many = +(T > 1), limit = this.smooth ? SMOOTH_MS : FAST_MS, size = this.cost[many] ? limit / this.cost[many] : many ? 2 * BATCH : 4, jobs = []; // cost and size count one layer for one word
    for (let t = 0, n; t < T; t += n) {
      n = Math.min(T - t, Math.max(1, Math.floor(size / WIDE)) * WIDE); const work = n > 1 ? Math.ceil(n / WIDE) * WIDE : 1, step = Math.max(1, Math.floor(size / work)); // 3 words take as long as 8
      queue.writeBuffer(this.u, 0, new Uint32Array([n, P + t])); queue.writeBuffer(this.x, 0, x, t * d, n * d);
      for (let i = 0; i < this.layers.length;) {
        const e = this.device.createCommandEncoder(), stop = Math.min(this.layers.length, i + step), job = { units: (stop - i) * work };
        dispatch(e, this.layers.slice(i, stop).flatMap((l) => l[chat]), n, P + t); i = stop;
        if (i === this.layers.length) {
          if (want === "all") e.copyBufferToBuffer(this.x, 0, this.read, t * d * 4, n * d * 4);
          else if (t + n === T) { if (want === "last") e.copyBufferToBuffer(this.x, (n - 1) * d * 4, this.read, 0, d * 4); else { e.copyBufferToBuffer(this.x, (n - 1) * d * 4, this.last, 0, d * 4); this.score(e); } }
        }
        // A few jobs wait in line, so the card never sits idle while the browser hears back. Other apps can get in between any two.
        await jobs.at(-QUEUE)?.done; job.sent = performance.now(); queue.submit([e.finish()]);
        job.done = queue.onSubmittedWorkDone().then(() => { job.end = performance.now(); }); jobs.push(job);
      }
    }
    const out = await this.fetch(want === "all" ? x.length : want === "last" ? d : c.vocab);
    await jobs.at(-1).done; this.learn(many, jobs, limit); return out;
  }

  /** Works out what one layer costs for one word, to size the next jobs. */
  learn(many, jobs, limit) {
    const old = this.cost[many], first = jobs[0], end = jobs.at(-1).end, units = jobs.reduce((n, j) => n + j.units, 0); let ms;
    // Jobs run back to back, so the time from one finishing to another finishing is pure work.
    if (jobs.length > 2) ms = (end - first.end) / (units - first.units);
    // With one or two, the time also holds the delay before the browser hears back. Trust it only if it's shorter than expected or far too long.
    else { ms = (end - first.sent) / units; if (old && ms > old && ms * Math.max(...jobs.map((j) => j.units)) < limit * 3) ms = old; }
    this.cost[many] = Math.max(old ? (old + ms) / 2 : ms, old / 2, 1e-4); if (!many) this.jobSize = first.units;
  }

  /** Scores every word in the vocabulary as the next word. */
  async pick(last) {
    this.device.queue.writeBuffer(this.last, 0, last);
    const e = this.device.createCommandEncoder(); this.score(e); this.device.queue.submit([e.finish()]);
    return this.fetch(this.model.cfg.vocab);
  }
  score(e) { dispatch(e, this.head, 1, 0); e.copyBufferToBuffer(this.logits, 0, this.read, 0, this.model.cfg.vocab * 4); }

  async fetch(n) {
    await this.read.mapAsync(GPUMapMode.READ, 0, n * 4);
    const out = new Float32Array(this.read.getMappedRange(0, n * 4).slice(0)); this.read.unmap(); return out;
  }

  destroy() { this.buffers.forEach((b) => b.destroy()); this.buffers = []; this.layers = []; this.got = {}; this.memory = []; this.words = null; }
}

/** GB of weights a second, timed with the engine's own maths on made-up weights about as big as one from a big model. */
export async function speedTest(device) {
  const cols = 4096, rows = 8192, s = new Stage(device, { cfg: { dim: cols, ffn: rows, heads: 1, kvHeads: 1, headDim: 32, ropeBase: 10000 } }, { from: 0, to: 0, ctx: 32 });
  try { const bytes = gpuBytes({ cols, rows, type: 2 }); await s.tune({ fmt: "q4", rows, cols, bytes, buf: s.buffer(bytes, GPUBufferUsage.STORAGE) }); return s.speeds[s.math]; } finally { s.destroy(); }
}

function dispatch(e, ops, T, P) {
  const pass = e.beginComputePass();
  for (const { many, ...one } of ops) { const o = T > 1 && many ? many : one; pass.setPipeline(o.p); pass.setBindGroup(0, o.bind); pass.dispatchWorkgroups(...o.groups(T, P)); }
  pass.end();
}
