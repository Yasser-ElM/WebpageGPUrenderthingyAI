// Runs a group of layers of a language model on the graphics card. One Stage = one computer's share of the model.
// The maths below is WGSL, the language WebGPU runs on the graphics card.
import { WORDS, gpuBytes, gpuFormat, readRow, toFloats, toGpu } from "./quant.js";

/** Most words handled in one go while reading a prompt. */
export const BATCH = 32;

// The screen and every other app share the graphics card, and it finishes one job before it looks at the next.
// So hand it small jobs, and leave gaps, or the whole computer stutters.
const JOB_MS = 12, REST = 0.25;
/** Waits without setTimeout, which browsers slow to once a second in tabs that aren't showing. */
const rest = (() => {
  let w, n = 0; const waiting = new Map();
  return (ms) => new Promise((r) => {
    if (!w) { w = new Worker(URL.createObjectURL(new Blob(["onmessage=({data:[i,ms]})=>setTimeout(postMessage,ms,i)"]))); w.onmessage = ({ data }) => { waiting.get(data)(); waiting.delete(data); }; }
    waiting.set(++n, r); w.postMessage([n, ms]);
  });
})();

export async function openGpu() {
  if (!globalThis.navigator?.gpu) throw new Error(globalThis.isSecureContext === false ? "WebGPU needs https:// or localhost" : "This browser doesn't have WebGPU. Try the latest Chrome or Edge on a computer.");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("No usable graphics card was found");
  const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
  const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
  const { vendor, architecture, description } = adapter.info ?? {};
  // SwiftShader is Chrome's stand-in that does the graphics card's work on the processor.
  return { device, name: [vendor, architecture, description].filter(Boolean).join(" "), software: !!adapter.info?.isFallbackAdapter || /swiftshader|llvmpipe/i.test(`${architecture} ${description}`) };
}

const HEAD = `struct U { T: u32, P: u32 }  // T: words in this batch, P: words already in memory
@group(0) @binding(0) var<uniform> u: U;
`;

/** output = weights x input, for every word in the batch. Weights stay compressed and are unpacked as they are read. */
const matmul = (fmt, rows, cols, bias) => `${HEAD}
@group(0) @binding(1) var<storage, read> W: array<u32>;
@group(0) @binding(2) var<storage, read> x: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> y: array<f32>;
${bias ? "@group(0) @binding(4) var<storage, read> bias: array<f32>;" : ""}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${rows}u) { return; }
  var s = 0.0; var p = g.x * ${(cols / 32) * WORDS[fmt]}u; var xi = g.y * ${cols / 4}u;
  for (var b = 0u; b < ${cols / 32}u; b++) {
    var q = 0.0;
${fmt === "q4" ? `    let m = unpack2x16float(W[p]); var all = vec4f();
    for (var w = 0u; w < 4u; w++) {
      let v = W[p + 1u + w]; let a = x[xi + w]; let c = x[xi + 4u + w];
      q += dot(vec4f(unpack4xU8(v & 0x0f0f0f0fu)), a) + dot(vec4f(unpack4xU8((v >> 4u) & 0x0f0f0f0fu)), c);
      all += a + c;
    }
    s += m.x * q + m.y * dot(all, vec4f(1.0));`
  : `    for (var w = 0u; w < 8u; w++) { q += dot(vec4f(unpack4xI8(W[p + 1u + w])), x[xi + w]); }
    s += bitcast<f32>(W[p]) * q;`}
    p += ${WORDS[fmt]}u; xi += 8u;
  }
  y[g.y * ${rows}u + g.x] = s${bias ? " + bias[g.x]" : ""};
}`;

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

/** How relevant is each earlier word to this one? */
const score = (c, ctx) => `${HEAD}
@group(0) @binding(1) var<storage, read> q: array<vec4f>;
@group(0) @binding(2) var<storage, read> k: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> s: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x > u.P + g.y) { return; }
  let a = (g.y * ${c.heads}u + g.z) * ${c.headDim / 4}u; let b = (g.x * ${c.kvHeads}u + g.z / ${c.heads / c.kvHeads}u) * ${c.headDim / 4}u;
  var d = 0.0; for (var i = 0u; i < ${c.headDim / 4}u; i++) { d += dot(q[a + i], k[b + i]); }
  s[(g.y * ${c.heads}u + g.z) * ${ctx}u + g.x] = d * ${1 / Math.sqrt(c.headDim)};
}`;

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

/** Mixes in information from the earlier words, using those shares. */
const gather = (c, ctx) => `${HEAD}
@group(0) @binding(1) var<storage, read> s: array<f32>;
@group(0) @binding(2) var<storage, read> v: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> y: array<vec4f>;
@compute @workgroup_size(${c.headDim / 4}) fn main(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) id: vec3u) {
  let row = id.x * ${c.heads}u + id.y; let kv = id.y / ${c.heads / c.kvHeads}u; var o = vec4f();
  for (var i = 0u; i <= u.P + id.x; i++) { o += s[row * ${ctx}u + i] * v[(i * ${c.kvHeads}u + kv) * ${c.headDim / 4}u + l]; }
  y[row * ${c.headDim / 4}u + l] = o;
}`;

const elementwise = (n, line) => `${HEAD}
@group(0) @binding(1) var<storage, read> b: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> a: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { let i = g.x; if (i < u.T * ${n / 4}u) { ${line} } }`;

/** Graphics memory needed besides the weights: working space, and each layer's memory of one chat. */
export function memoryNeeds(c, ctx) {
  const perWord = 2 * c.dim + 2 * c.heads * c.headDim + 2 * c.kvHeads * c.headDim + 2 * c.ffn + c.heads * ctx;
  return { working: perWord * BATCH * 4 + ctx * c.headDim * 4, chatPerLayer: 2 * ctx * c.kvHeads * c.headDim * 4 };
}
/** Everything a layer needs, by layer. */
export function layerBytes(model, ctx, chats = 1) {
  const out = new Array(model.cfg.layers).fill(memoryNeeds(model.cfg, ctx).chatPerLayer * chats);
  for (const t of model.tensors.values()) { const m = /^blk\.(\d+)\./.exec(t.name); if (m) out[m[1]] += t.rows > 1 ? gpuBytes(t) : t.cols * 4; }
  return out;
}
export const headBytes = (model) => gpuBytes(model.tensors.get("output.weight") ?? model.tensors.get("token_embd.weight"));

export class Stage {
  /** Holds layers from (included) to to (not included), and remembers `chats` separate chats. The Host's stage also has the word list and the word picker. */
  constructor(device, model, { from, to, ctx, host = false, smooth = true, chats = 1 }) {
    Object.assign(this, { device, model, from, to, ctx, host, smooth, chats, job: 4, longest: 0, layers: [], buffers: [], pipelines: new Map() });
    const S = GPUBufferUsage.STORAGE, IN = GPUBufferUsage.COPY_DST, OUT = GPUBufferUsage.COPY_SRC, c = model.cfg;
    const b = (n, usage = S) => this.buffer(n * 4, usage);
    this.u = this.buffer(16, GPUBufferUsage.UNIFORM | IN);
    this.x = b(BATCH * c.dim, S | IN | OUT); this.h = b(BATCH * c.dim);
    this.q = b(BATCH * c.heads * c.headDim); this.k = b(BATCH * c.kvHeads * c.headDim, S | OUT); this.v = b(BATCH * c.kvHeads * c.headDim, S | OUT);
    this.s = b(BATCH * c.heads * ctx); this.a = b(BATCH * c.heads * c.headDim); this.f = b(BATCH * c.ffn); this.g = b(BATCH * c.ffn);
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
    // Programs that don't use T or P have no slot 0.
    const entries = buffers.map((buffer, i) => ({ binding: i + 1, resource: { buffer } }));
    if (/u\.[TP]/.test(code)) entries.unshift({ binding: 0, resource: { buffer: this.u } });
    return { p, bind: this.device.createBindGroup({ layout: p.getBindGroupLayout(0), entries }), groups };
  }

  /** Downloads this stage's tensors and nothing else. onProgress(bytesDone, bytesTotal) */
  async load(onProgress, signal) {
    const { cfg: c, tensors, source } = this.model, wanted = [...tensors.values()].filter((t) => {
      const m = /^blk\.(\d+)\./.exec(t.name); return m ? +m[1] >= this.from && +m[1] < this.to : this.host;
    });
    const total = wanted.reduce((n, t) => n + t.bytes, 0); let done = 0; const got = {};
    this.device.pushErrorScope("out-of-memory"); this.device.pushErrorScope("validation");
    try {
      for (const t of wanted) {
        signal?.throwIfAborted();
        const raw = await source.read(t.offset, t.bytes, (n) => onProgress?.(done += n, total));
        if (t.rows === 1) { got[t.name] = { buf: this.upload(toFloats(t, raw)) }; continue; }
        const data = toGpu(t, raw), e = got[t.name] = { fmt: gpuFormat(t.type), rows: t.rows, cols: t.cols };
        if (t.name === "token_embd.weight") this.words = { ...e, data };
        if (t.name === "token_embd.weight" && !c.tied) continue;
        e.buf = this.buffer(data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        for (let i = 0, step = 4 << 20; i < data.length; i += step) { // 16 MB at a time
          this.device.queue.writeBuffer(e.buf, i * 4, data, i, Math.min(step, data.length - i)); await this.device.queue.onSubmittedWorkDone();
        }
      }
      for (let i = this.from; i < this.to; i++) this.layers.push(this.layer((n) => got[`blk.${i}.${n}`]));
      if (this.host) this.buildHead(got);
    } finally {
      const bad = await this.device.popErrorScope(), oom = await this.device.popErrorScope();
      if (oom) throw new Error("This graphics card ran out of memory. Offer less, or add another computer.");
      if (bad) throw new Error("The graphics card refused the model: " + bad.message);
    }
    return this;
  }

  mul(w, x, y, bias, rows = (T) => T) { return this.op(matmul(w.fmt, w.rows, w.cols, !!bias), bias ? [w.buf, x, y, bias.buf] : [w.buf, x, y], (T) => [Math.ceil(w.rows / 64), rows(T)]); }

  layer(t) {
    const c = this.model.cfg, { heads: H, kvHeads: K, headDim: D } = c, S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const memory = Array.from({ length: this.chats }, () => ({ k: this.buffer(this.ctx * K * D * 4, S), v: this.buffer(this.ctx * K * D * 4, S) })), eps = c.eps.toExponential();
    const each = (n) => (T) => [Math.ceil((T * n) / 256)], add = "a[i] += b[i];";
    const make = [
      this.op(norm(c.dim, eps), [t("attn_norm.weight").buf, this.h, this.x], (T) => [T]),
      this.mul(t("attn_q.weight"), this.h, this.q, t("attn_q.bias")), this.mul(t("attn_k.weight"), this.h, this.k, t("attn_k.bias")), this.mul(t("attn_v.weight"), this.h, this.v, t("attn_v.bias")),
      ...(c.qkNorm ? [this.op(norm(D, eps, true), [t("attn_q_norm.weight").buf, this.q], (T) => [T * H]), this.op(norm(D, eps, true), [t("attn_k_norm.weight").buf, this.k], (T) => [T * K])] : []),
      this.op(rope(H, D, c.pairedRope), [this.table, this.q], (T) => [Math.ceil((T * H * D) / 128)]), this.op(rope(K, D, c.pairedRope), [this.table, this.k], (T) => [Math.ceil((T * K * D) / 128)]),
    ];
    // Each chat has its own memory, so these two steps can only ever look at one chat's words.
    const look = memory.map((m) => [
      this.op(score(c, this.ctx), [this.q, m.k, this.s], (T, P) => [Math.ceil((P + T) / 64), T, H]),
      this.op(softmax(c, this.ctx), [this.s], (T) => [T, H]),
      this.op(gather(c, this.ctx), [this.s, m.v, this.a], (T) => [T, H]),
    ]);
    const rest = [
      this.mul(t("attn_output.weight"), this.a, this.h), this.op(elementwise(c.dim, add), [this.h, this.x], each(c.dim)),
      this.op(norm(c.dim, eps), [t("ffn_norm.weight").buf, this.h, this.x], (T) => [T]),
      this.mul(t("ffn_gate.weight"), this.h, this.g), this.mul(t("ffn_up.weight"), this.h, this.f),
      this.op(elementwise(c.ffn, "let g = b[i]; a[i] *= g / (1.0 + exp(-g));"), [this.g, this.f], each(c.ffn)),
      this.mul(t("ffn_down.weight"), this.f, this.h), this.op(elementwise(c.dim, add), [this.h, this.x], each(c.dim)),
    ];
    return { make, use: look.map((l) => [...l, ...rest]), memory };
  }

  buildHead(got) {
    const c = this.model.cfg, S = GPUBufferUsage.STORAGE, out = got["output.weight"] ?? got["token_embd.weight"];
    this.last = this.buffer(c.dim * 4, S | GPUBufferUsage.COPY_DST); const n = this.buffer(c.dim * 4, S);
    this.logits = this.buffer(c.vocab * 4, S | GPUBufferUsage.COPY_SRC);
    this.head = [this.op(norm(c.dim, c.eps.toExponential()), [got["output_norm.weight"].buf, n, this.last], () => [1]), this.mul(out, n, this.logits, null, () => 1)];
  }

  /** Looks up the starting numbers for each word. */
  embed(ids) {
    const d = this.model.cfg.dim, out = new Float32Array(ids.length * d), w = this.words;
    ids.forEach((id, i) => readRow(w.fmt, w.data, d, id, out, i * d)); return out;
  }

  /** Runs these layers over a batch of words. P = how many words came before in this chat. Returns the numbers for all words, or just the last. */
  async run(x, P, lastOnly = false, chat = 0) {
    const { model: { cfg: c }, device } = this, T = x.length / c.dim, kv = c.kvHeads * c.headDim * 4;
    if (!Number.isInteger(T) || T < 1 || T > BATCH || !Number.isInteger(P) || P < 0 || P + T > this.ctx || !(Number.isInteger(chat) && chat >= 0 && chat < this.chats)) throw new Error("Bad batch");
    if (!this.layers.length) return lastOnly ? x.slice(-c.dim) : x;
    const out = lastOnly ? null : new Float32Array(x.length);
    for (let t = 0; ;) {
      const n = this.smooth ? Math.min(T - t, Math.max(1, Math.floor(this.job))) : T - t, end = t + n === T;
      device.queue.writeBuffer(this.u, 0, new Uint32Array([n, P + t])); device.queue.writeBuffer(this.x, 0, x, t * c.dim, n * c.dim);
      for (let i = 0; i < this.layers.length;) {
        const e = device.createCommandEncoder(), stop = Math.min(this.layers.length, i + (this.smooth ? Math.max(1, Math.floor(this.job / n)) : 4)), size = (stop - i) * n;
        for (; i < stop; i++) {
          const l = this.layers[i], own = l.memory[chat]; dispatch(e, l.make, n, P + t);
          e.copyBufferToBuffer(this.k, 0, own.k, (P + t) * kv, n * kv); e.copyBufferToBuffer(this.v, 0, own.v, (P + t) * kv, n * kv);
          dispatch(e, l.use[chat], n, P + t);
        }
        device.queue.submit([e.finish()]); if (this.smooth) await this.breathe(size);
      }
      if (!lastOnly) out.set(await this.fetch(device.createCommandEncoder(), this.x, 0, n * c.dim), t * c.dim);
      else if (end) return this.fetch(device.createCommandEncoder(), this.x, (n - 1) * c.dim, c.dim);
      if (end) return out; t += n;
    }
  }

  /** Waits for a job to finish, learns how big jobs can be on this card (in layers x words), then leaves a gap. */
  async breathe(size) {
    const t = performance.now(); await this.device.queue.onSubmittedWorkDone(); const ms = performance.now() - t; this.longest = Math.max(this.longest, ms);
    if (ms > JOB_MS * 1.4) this.job = Math.max(1, Math.min(this.job, size) * Math.max(0.3, JOB_MS / ms)); else if (ms < JOB_MS * 0.7 && size >= Math.floor(this.job) * 0.6) this.job = Math.min(this.layers.length * BATCH, this.job * 1.5);
    if (ms * REST > 1) await rest(Math.min(ms * REST, 50));
  }

  /** Scores every word in the vocabulary as the next word. */
  async pick(last) {
    this.device.queue.writeBuffer(this.last, 0, last);
    const e = this.device.createCommandEncoder(); dispatch(e, this.head, 1, 0);
    return this.fetch(e, this.logits, 0, this.model.cfg.vocab);
  }

  async fetch(e, from, at, n) {
    e.copyBufferToBuffer(from, at * 4, this.read, 0, n * 4); this.device.queue.submit([e.finish()]);
    await this.read.mapAsync(GPUMapMode.READ, 0, n * 4);
    const out = new Float32Array(this.read.getMappedRange(0, n * 4).slice(0)); this.read.unmap(); return out;
  }

  destroy() { this.buffers.forEach((b) => b.destroy()); this.buffers = []; this.layers = []; this.words = null; }
}

function dispatch(e, ops, T, P) {
  const pass = e.beginComputePass();
  for (const o of ops) { pass.setPipeline(o.p); pass.setBindGroup(0, o.bind); pass.dispatchWorkgroups(...o.groups(T, P)); }
  pass.end();
}
