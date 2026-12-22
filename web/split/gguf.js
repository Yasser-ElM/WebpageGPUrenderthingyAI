// Reads GGUF model files piece by piece, so a computer only downloads the layers it was given.

const CACHE = "split-engine-v1";

/** Reads byte ranges over HTTP and keeps them in the browser's cache. */
export class HttpSource {
  constructor(url) { this.url = url; }
  async read(offset, length, onBytes) {
    const key = `${this.url}${this.url.includes("?") ? "&" : "?"}bytes=${offset}-${length}`;
    const cache = await globalThis.caches?.open(CACHE).catch(() => null);
    const hit = await cache?.match(key).catch(() => null);
    if (hit) { const b = await hit.arrayBuffer(); if (b.byteLength === length) { onBytes?.(length); return b; } }
    const res = await fetch(this.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    // 200 means the server ignored the range and is sending the whole model.
    if (res.status !== 206) { await res.body?.cancel(); throw new Error(res.ok ? "This model's server can't send part of a file" : `Could not download the model (error ${res.status})`); }
    const out = new Uint8Array(length); let n = 0;
    for (const r = res.body.getReader(); ;) {
      const { done, value } = await r.read(); if (done) break;
      if (n + value.length > length) throw new Error("The model's server sent too much data");
      out.set(value, n); n += value.length; onBytes?.(value.length);
    }
    if (n !== length && !(offset === 0)) throw new Error("The model download was cut short"); // the first read may run past a tiny file
    // A full cache only means downloading again next time.
    if (n === length) await cache?.put(key, new Response(out)).catch(() => {});
    return n === length ? out.buffer : out.buffer.slice(0, n);
  }
}

class Short extends Error {}
const TYPE_BYTES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

class Cursor {
  constructor(buf) { this.v = new DataView(buf); this.b = new Uint8Array(buf); this.p = 0; this.td = new TextDecoder(); }
  need(n) { if (this.p + n > this.b.length) throw new Short(); const p = this.p; this.p += n; return p; }
  u32() { return this.v.getUint32(this.need(4), true); }
  u64() { return Number(this.v.getBigUint64(this.need(8), true)); }
  str() { const n = this.u64(); const p = this.need(n); return this.td.decode(this.b.subarray(p, p + n)); }
  value(type) {
    if (type === 8) return this.str();
    if (type === 9) { const t = this.u32(), n = this.u64(), a = new Array(n); for (let i = 0; i < n; i++) a[i] = this.value(t); return a; }
    if (!TYPE_BYTES[type]) throw new Error("Not a readable GGUF file");
    const p = this.need(TYPE_BYTES[type]), v = this.v;
    switch (type) {
      case 0: return v.getUint8(p); case 1: return v.getInt8(p); case 2: return v.getUint16(p, true); case 3: return v.getInt16(p, true);
      case 4: return v.getUint32(p, true); case 5: return v.getInt32(p, true); case 6: return v.getFloat32(p, true); case 7: return !!v.getUint8(p);
      case 10: return Number(v.getBigUint64(p, true)); case 11: return Number(v.getBigInt64(p, true)); default: return v.getFloat64(p, true);
    }
  }
}

/** Bytes per block and weights per block, for the number formats we can read. */
export const GGML = {
  0: { name: "F32", bytes: 4, block: 1 }, 1: { name: "F16", bytes: 2, block: 1 }, 30: { name: "BF16", bytes: 2, block: 1 },
  2: { name: "Q4_0", bytes: 18, block: 32 }, 3: { name: "Q4_1", bytes: 20, block: 32 }, 8: { name: "Q8_0", bytes: 34, block: 32 },
  12: { name: "Q4_K", bytes: 144, block: 256 }, 14: { name: "Q6_K", bytes: 210, block: 256 },
};

function parse(buf) {
  const c = new Cursor(buf);
  if (c.u32() !== 0x46554747) throw new Error("Not a GGUF model file");
  const version = c.u32(); if (version !== 2 && version !== 3) throw new Error(`GGUF version ${version} is not supported`);
  const nTensors = c.u64(), nMeta = c.u64(), meta = {}, tensors = new Map();
  for (let i = 0; i < nMeta; i++) { const k = c.str(); meta[k] = c.value(c.u32()); }
  for (let i = 0; i < nTensors; i++) {
    const name = c.str(), dims = Array.from({ length: c.u32() }, () => c.u64()), type = c.u32(), offset = c.u64();
    const f = GGML[type], count = dims.reduce((a, b) => a * b, 1);
    tensors.set(name, { name, cols: dims[0], rows: count / dims[0], type, offset, bytes: f ? (count / f.block) * f.bytes : 0 });
  }
  const align = meta["general.alignment"] ?? 32, base = Math.ceil(c.p / align) * align;
  for (const t of tensors.values()) t.offset += base;
  return { meta, tensors };
}

/** Opens a model: reads its header (settings, word list, where each layer sits) and nothing else. */
export async function openModel(source) {
  for (let size = 4 << 20; size <= 256 << 20; size *= 2) {
    const buf = await source.read(0, size);
    try { const { meta, tensors } = parse(buf); return { source, meta, tensors, cfg: config(meta, tensors) }; }
    catch (e) { if (!(e instanceof Short) || buf.byteLength < size) throw e instanceof Short ? new Error("The model file is cut short") : e; }
  }
  throw new Error("The model's header is too big");
}

function config(meta, tensors) {
  const a = meta["general.architecture"], g = (k) => meta[`${a}.${k}`];
  if (!["llama", "qwen2", "qwen3"].includes(a)) throw new Error(`This engine can't run "${a}" models yet`);
  if (tensors.has("rope_freqs.weight") || !["none", undefined].includes(g("rope.scaling.type"))) throw new Error("This model stretches its context in a way the engine doesn't support yet");
  const heads = g("attention.head_count"), dim = g("embedding_length");
  return {
    arch: a, dim, heads, layers: g("block_count"), kvHeads: g("attention.head_count_kv") ?? heads, headDim: g("attention.key_length") ?? dim / heads,
    ffn: g("feed_forward_length"), eps: g("attention.layer_norm_rms_epsilon"), ropeBase: g("rope.freq_base") ?? 10000, maxContext: g("context_length"),
    vocab: tensors.get("token_embd.weight").rows, pairedRope: a === "llama",
    qkNorm: tensors.has("blk.0.attn_q_norm.weight"), bias: tensors.has("blk.0.attn_q.bias"), tied: !tensors.has("output.weight"),
  };
}
