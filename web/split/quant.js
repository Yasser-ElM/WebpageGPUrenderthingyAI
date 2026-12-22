// Turns the number formats found in model files into the two the GPU code understands:
//   q4: blocks of 32 weights in 5 words: [scale, lowest value] as two 16-bit floats, then 32 four-bit numbers
//   q8: blocks of 32 weights in 9 words: scale as a 32-bit float, then 32 eight-bit numbers
import { GGML } from "./gguf.js";

export const WORDS = { q4: 5, q8: 9 };
export const gpuFormat = (type) => (["Q4_0", "Q4_1", "Q4_K"].includes(GGML[type]?.name) ? "q4" : "q8");
export const gpuBytes = (t) => ((t.cols * t.rows) / 32) * WORDS[gpuFormat(t.type)] * 4;

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
export function fromHalf(h) {
  const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1;
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
}
export function toHalf(x) {
  f32[0] = x; const b = u32[0], s = (b >>> 16) & 0x8000, a = Math.abs(f32[0]);
  if (a >= 65520) return s | 0x7c00;
  if (a < 2 ** -14) return s | roundEven(a * 2 ** 24); // may round up into the smallest normal number, which is still right
  const e = ((b >>> 23) & 255) - 127;
  return s | (((e + 15) << 10) + roundEven((a / 2 ** e - 1) * 1024));
}
const roundEven = (x) => { const f = Math.floor(x), d = x - f; return d > 0.5 || (d === 0.5 && f & 1) ? f + 1 : f; };

/** @returns {Uint32Array} the tensor in its gpuFormat */
export function toGpu(t, buf) {
  const kind = GGML[t.type]; if (!kind) throw new Error(`Number format ${t.type} in ${t.name} is not supported`);
  if (t.cols % 32) throw new Error(`${t.name} has an unsupported shape`);
  const src = new Uint8Array(buf), blocks = (t.cols * t.rows) / 32, v = new DataView(buf);
  if (kind.name === "Q4_1") return new Uint32Array(buf); // already in this layout
  const fmt = gpuFormat(t.type), out = new Uint32Array(blocks * WORDS[fmt]), o8 = new Uint8Array(out.buffer);
  if (kind.name === "Q4_0") {
    for (let b = 0, i = 0, o = 0; b < blocks; b++, i += 18, o += 20) {
      const d = v.getUint16(i, true); out[o / 4] = d | (toHalf(-8 * fromHalf(d)) << 16);
      for (let j = 0; j < 16; j++) o8[o + 4 + j] = src[i + 2 + j]; // unsigned 0..15, the lowest value handles the minus 8
    }
  } else if (kind.name === "Q4_K") {
    for (let s = 0, i = 0, o = 0; s < blocks / 8; s++, i += 144) {
      const d = fromHalf(v.getUint16(i, true)), dm = fromHalf(v.getUint16(i + 2, true)), k = i + 4, q = i + 16;
      for (let b = 0; b < 8; b++, o += 20) {
        const scale = b < 4 ? src[k + b] & 63 : (src[k + b + 4] & 15) | ((src[k + b - 4] >> 6) << 4);
        const low = b < 4 ? src[k + 4 + b] & 63 : (src[k + b + 4] >> 4) | ((src[k + b] >> 6) << 4);
        out[o / 4] = toHalf(d * scale) | (toHalf(-dm * low) << 16);
        const p = q + (b >> 1) * 32, sh = b & 1 ? 4 : 0;
        for (let j = 0; j < 16; j++) o8[o + 4 + j] = ((src[p + j] >> sh) & 15) | (((src[p + 16 + j] >> sh) & 15) << 4);
      }
    }
  } else if (kind.name === "Q8_0") {
    for (let b = 0, i = 0, o = 0; b < blocks; b++, i += 34, o += 36) { f32[0] = fromHalf(v.getUint16(i, true)); out[o / 4] = u32[0]; o8.set(src.subarray(i + 2, i + 34), o + 4); }
  } else {
    // Q6_K and plain numbers: work out the real values 256 at a time, then round to 8 bits.
    const w = new Float32Array(256), at = kind.name === "Q6_K" ? null : plain(kind.name, v), o8s = new Int8Array(out.buffer);
    for (let s = 0, o = 0; s < blocks * 32; s += 256) {
      if (at) for (let j = 0; j < 256; j++) w[j] = s + j < blocks * 32 ? at(s + j) : 0; else sixBit(src, v, (s / 256) * 210, w);
      for (let b = 0; b < 256 && s + b < blocks * 32; b += 32, o += 36) {
        let max = 0; for (let j = b; j < b + 32; j++) max = Math.max(max, Math.abs(w[j]));
        f32[0] = max / 127; out[o / 4] = u32[0]; if (!max) continue;
        for (let j = 0, k = 127 / max; j < 32; j++) o8s[o + 4 + j] = Math.round(w[b + j] * k);
      }
    }
  }
  return out;
}
/** For the graphics card: all the numbers first, then all the scales. It can then read 16 bytes at once. */
export function unzip(fmt, data) {
  const w = WORDS[fmt], n = data.length / w, out = new Uint32Array(data.length);
  for (let b = 0, i = 0, o = 0; b < n; b++) { out[n * (w - 1) + b] = data[i++]; for (let j = 1; j < w; j++) out[o++] = data[i++]; }
  return out;
}
const plain = (name, v) => name === "F32" ? (i) => v.getFloat32(i * 4, true) : name === "F16" ? (i) => fromHalf(v.getUint16(i * 2, true)) : (i) => { u32[0] = v.getUint16(i * 2, true) << 16; return f32[0]; };
function sixBit(src, v, at, w) { // 128 low parts per 64 bytes, then 2-bit high parts, then 16 scales, then the main scale
  const d = fromHalf(v.getUint16(at + 208, true));
  for (let j = 0; j < 256; j++) {
    const half = j >> 7, r = j & 127, low = (src[at + half * 64 + (r & 63)] >> (r >> 6 ? 4 : 0)) & 15, high = (src[at + 128 + half * 32 + (r & 31)] >> ((r >> 5) * 2)) & 3;
    w[j] = d * v.getInt8(at + 192 + (j >> 4)) * ((low | (high << 4)) - 32);
  }
}

/** Small one-dimensional tensors (norms, biases) stay as ordinary 32-bit numbers. */
export function toFloats(t, buf) {
  if (![0, 1, 30].includes(t.type)) throw new Error(`Number format of ${t.name} is not supported`);
  const at = plain(GGML[t.type].name, new DataView(buf)); return Float32Array.from({ length: t.cols * t.rows }, (_, i) => at(i));
}

/** Reads one row back, for looking up a word's numbers without using the GPU. */
export function readRow(fmt, data, cols, row, out, at) {
  const b8 = new Uint8Array(data.buffer, data.byteOffset), i8 = new Int8Array(data.buffer, data.byteOffset), n = cols / 32;
  for (let b = 0; b < n; b++) {
    const w = (row * n + b) * WORDS[fmt], o = at + b * 32;
    if (fmt === "q4") { const s = fromHalf(data[w] & 0xffff), m = fromHalf(data[w] >>> 16); for (let j = 0; j < 16; j++) { const q = b8[w * 4 + 4 + j]; out[o + j] = (q & 15) * s + m; out[o + 16 + j] = (q >> 4) * s + m; } }
    else { u32[0] = data[w]; const s = f32[0]; for (let j = 0; j < 32; j++) out[o + j] = i8[w * 4 + 4 + j] * s; }
  }
}
