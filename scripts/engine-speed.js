// Times the split engine on this computer's graphics card, with made-up weights, so there is nothing to download.
// Open any page of the site, open the browser's console (F12), paste this file, press Enter. Needs about 0.8 GB of graphics memory.
// It holds 8 layers shaped like Qwen3 4B and runs them over and over to make 36. Real answers would take the same time a word.
await (async () => {
  const { Stage, openGpu } = await import("/split/gpu.js"), { toHalf } = await import("/split/quant.js"), { device: d } = await openGpu(), S = GPUBufferUsage;
  const c = { layers: 36, dim: 2560, ffn: 9728, heads: 32, kvHeads: 8, headDim: 128, vocab: 151936, eps: 1e-6, ropeBase: 1e6, pairedRope: false, qkNorm: true, tied: true };
  const s = new Stage(d, { cfg: c, tensors: new Map() }, { from: 0, to: 8, ctx: 2048, host: true }), g = s.got;
  const fill = (buf, from, to, make) => { const a = Uint32Array.from({ length: 1 << 20 }, make); for (let at = from; at < to; at += a.length) d.queue.writeBuffer(buf, at * 4, a, 0, Math.min(a.length, to - at)); };
  const weights = (rows, cols) => {
    const numbers = (rows * cols) / 8, all = numbers + (rows * cols) / 32, buf = s.buffer(all * 4, S.STORAGE | S.COPY_DST), size = 0.16 / Math.sqrt(cols);
    fill(buf, 0, numbers, () => Math.random() * 2 ** 32); fill(buf, numbers, all, () => toHalf(size) + toHalf(-7.5 * size) * 65536);
    return { fmt: "q4", rows, cols, bytes: all * 4, buf };
  };
  const ones = (n) => ({ buf: s.upload(new Float32Array(n).fill(1)) }), H = c.heads * c.headDim, K = c.kvHeads * c.headDim;
  for (let i = 0; i < 8; i++) {
    for (const [name, n] of [["attn_norm", c.dim], ["ffn_norm", c.dim], ["attn_q_norm", c.headDim], ["attn_k_norm", c.headDim]]) g[`blk.${i}.${name}.weight`] = ones(n);
    for (const [name, rows, cols] of [["attn_q", H, c.dim], ["attn_k", K, c.dim], ["attn_v", K, c.dim], ["attn_output", c.dim, H], ["ffn_gate", c.ffn, c.dim], ["ffn_up", c.ffn, c.dim], ["ffn_down", c.dim, c.ffn]]) g[`blk.${i}.${name}.weight`] = weights(rows, cols);
  }
  g["output_norm.weight"] = ones(c.dim); g["token_embd.weight"] = weights(c.vocab, c.dim);
  await s.tune(g["blk.0.ffn_down.weight"]); s.build(); s.buildHead(g); const eight = s.layers; s.layers = Array.from({ length: c.layers }, (_, i) => eight[i % 8]);
  const time = async (words, before, want, times) => { // the middle of the later half, once the job sizes have settled
    const x = Float32Array.from({ length: words * c.dim }, () => Math.random() - 0.5), ms = [];
    for (let i = 0; i < times; i++) { const t = performance.now(), out = await s.run(x, before, want); ms.push(performance.now() - t); if (!out.every(Number.isFinite)) throw new Error("Broken numbers"); }
    return ms.slice(times >> 1).sort((a, b) => a - b)[times >> 2];
  };
  const read = await time(32, 64, "last", 8), early = await time(1, 200, "scores", 24), late = await time(1, 1500, "scores", 24); s.destroy(); d.destroy();
  const r = { "reading a question, word pieces a second": +(32000 / read).toFixed(1), "writing, word pieces a second": +(1000 / early).toFixed(1), "writing late in a long chat": +(1000 / late).toFixed(1), maths: s.math };
  console.table(r); return r;
})();
