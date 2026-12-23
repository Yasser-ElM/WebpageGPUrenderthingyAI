// Turns the number formats found in model files into the two the GPU code understands. Both store weights in blocks of 32:
//   q4: 4 words of four-bit numbers per block, and one word with [scale, lowest value] as two 16-bit floats
//   q8: 8 words of eight-bit numbers per block, and one word with the scale as a 32-bit float
// All the numbers come first, then all the scales, so the graphics card can read 16 bytes at once. This runs over every
// byte of the model, so it works on 4 bytes at a time wherever it can.
import { GGML } from "./gguf.js";

export const WORDS = { q4: 5, q8: 9 };
export const gpuFormat = (type) => (["Q4_0", "Q4_1", "Q4_K"].includes(GGML[type]?.name) ? "q4" : "q8");
/** Rows are stored 64 at a time, see Stage.arrange. */
export const gpuBytes = (t) => ((t.cols * Math.ceil(t.rows / 64) * 64) / 32) * WORDS[gpuFormat(t.type)] * 4;

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
export function fromHalf(h) {
  const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1;
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
}
export function toHalf(x) {
  f32[0] = x; const b = u32[0], s = (b >>> 16) & 0x8000, e = (b >>> 23) & 255;
  if (e >= 113 && e < 143) { // ordinary numbers, nearly always: drop 13 bits and round
    const h = ((e - 112) << 10) | ((b >>> 13) & 1023), rest = b & 0x1fff; // rounding up may carry into the exponent, which is still right
    return s | (h + (rest > 0x1000 || (rest === 0x1000 && h & 1) ? 1 : 0));
  }
  return s | (e >= 143 ? 0x7c00 : roundEven(Math.abs(f32[0]) * 2 ** 24)); // too big, or so small that it has fewer digits
}
const roundEven = (x) => { const f = Math.floor(x), d = x - f; return d > 0.5 || (d === 0.5 && f & 1) ? f + 1 : f; };

const M = 0x0f0f0f0f;
/** @returns {Uint32Array} the tensor in its gpuFormat */
export function toGpu(t, buf) {
  const kind = GGML[t.type]; if (!kind) throw new Error(`Number format ${t.type} in ${t.name} is not supported`);
  if (t.cols % 32) throw new Error(`${t.name} has an unsupported shape`);
  const blocks = (t.cols * t.rows) / 32, words = WORDS[gpuFormat(t.type)], out = new Uint32Array(blocks * words), scales = blocks * (words - 1);
  if (kind.name === "Q4_1") {
    for (let b = 0, i = 0, o = 0, src = new Uint32Array(buf); b < blocks; b++, i += 5, o += 4) { out[scales + b] = src[i]; out[o] = src[i + 1]; out[o + 1] = src[i + 2]; out[o + 2] = src[i + 3]; out[o + 3] = src[i + 4]; }
  } else if (kind.name === "Q4_0") {
    for (let b = 0, i = 0, o = 0, src = new Uint16Array(buf); b < blocks; b++) {
      const d = src[i++]; out[scales + b] = d | (toHalf(-8 * fromHalf(d)) << 16); // stored as 0 to 15, the lowest value handles the minus 8
      for (let j = 0; j < 4; j++, i += 2) out[o++] = src[i] | (src[i + 1] << 16);
    }
  } else if (kind.name === "Q4_K") {
    const src = new Uint32Array(buf); // 8 blocks in 36 words: 1 for both scales, 3 for each block's own scale and lowest value, 32 for the numbers
    for (let s = 0, i = 0, o = 0; s < blocks / 8; s++, i += 36) {
      const d = fromHalf(src[i] & 0xffff), low = -fromHalf(src[i] >>> 16), x = src[i + 1], y = src[i + 2], z = src[i + 3];
      for (let b = 0; b < 4; b++) {
        const sh = b * 8, p = x >>> sh, q = y >>> sh, r = z >>> sh, at = scales + s * 8 + b;
        out[at] = toHalf(d * (p & 63)) | (toHalf(low * (q & 63)) << 16);
        out[at + 4] = toHalf(d * ((r & 15) | ((p >> 2) & 48))) | (toHalf(low * (((r >> 4) & 15) | ((q >> 2) & 48))) << 16);
      }
      // Two blocks share 8 words: one has the low halves of the bytes, the other the high halves.
      for (let b = 0, k = i + 4; b < 4; b++, k += 8, o += 8) for (let j = 0; j < 4; j++) { const e = src[k + j], f = src[k + 4 + j]; out[o + j] = (e & M) | ((f & M) << 4); out[o + 4 + j] = ((e >>> 4) & M) | (f & ~M); }
    }
  } else if (kind.name === "Q8_0") {
    for (let b = 0, i = 0, o = 0, src = new Uint16Array(buf); b < blocks; b++) { f32[0] = fromHalf(src[i++]); out[scales + b] = u32[0]; for (let j = 0; j < 8; j++, i += 2) out[o++] = src[i] | (src[i + 1] << 16); }
  } else {
    // Q6_K and plain numbers: work out the real values 256 at a time, then round to 8 bits.
    const v = new DataView(buf), src = new Uint8Array(buf), w = new Float32Array(256), at = kind.name === "Q6_K" ? null : plain(kind.name, v), o8 = new Int8Array(out.buffer), all = blocks * 32;
    for (let s = 0; s < all; s += 256) {
      if (at) for (let j = 0; j < 256; j++) w[j] = s + j < all ? at(s + j) : 0; else sixBit(src, v, (s / 256) * 210, w);
      for (let b = 0; b < 256 && s + b < all; b += 32) {
        let max = 0; for (let j = b; j < b + 32; j++) { max = Math.max(max, Math.abs(w[j])); }
        f32[0] = max / 127; out[scales + (s + b) / 32] = u32[0]; if (!max) continue;
        for (let j = b, k = 127 / max; j < b + 32; j++) o8[s + j] = ((w[j] * k + 128.5) | 0) - 128; // rounds to the nearest without an if, which is much faster
      }
    }
  }
  return out;
}
const plain = (name, v) => name === "F32" ? (i) => v.getFloat32(i * 4, true) : name === "F16" ? (i) => fromHalf(v.getUint16(i * 2, true)) : (i) => { u32[0] = v.getUint16(i * 2, true) << 16; return f32[0]; };
function sixBit(src, v, at, w) { // 128 low parts per 64 bytes, then 2-bit high parts, then 16 scales, then the main scale
  const d = fromHalf(v.getUint16(at + 208, true));
  for (let g = 0; g < 16; g++) { // each scale covers 16 numbers
    const half = g >> 3, r = (g & 7) * 16, low = at + half * 64 + (r & 63), high = at + 128 + half * 32 + (r & 31), ls = r >> 6 ? 4 : 0, hs = (r >> 5) * 2, scale = d * v.getInt8(at + 192 + g);
    for (let j = 0; j < 16; j++) w[g * 16 + j] = scale * ((((src[low + j] >> ls) & 15) | (((src[high + j] >> hs) & 3) << 4)) - 32);
  }
}

/** Small one-dimensional tensors (norms, biases) stay as ordinary 32-bit numbers. */
export function toFloats(t, buf) {
  if (![0, 1, 30].includes(t.type)) throw new Error(`Number format of ${t.name} is not supported`);
  const at = plain(GGML[t.type].name, new DataView(buf)); return Float32Array.from({ length: t.cols * t.rows }, (_, i) => at(i));
}

/** Reads one row back, for looking up a word's numbers without using the GPU. */
export function readRow(fmt, data, cols, row, out, at) {
  const b8 = new Uint8Array(data.buffer, data.byteOffset), i8 = new Int8Array(data.buffer, data.byteOffset), n = cols / 32, size = WORDS[fmt] - 1, scales = (data.length / WORDS[fmt]) * size;
  for (let b = 0; b < n; b++) {
    const block = row * n + b, i = block * size * 4, h = data[scales + block], o = at + b * 32;
    if (fmt === "q4") { const s = fromHalf(h & 0xffff), m = fromHalf(h >>> 16); for (let j = 0; j < 16; j++) { const q = b8[i + j]; out[o + j] = (q & 15) * s + m; out[o + 16 + j] = (q >> 4) * s + m; } }
    else { u32[0] = h; const s = f32[0]; for (let j = 0; j < 32; j++) out[o + j] = i8[i + j] * s; }
  }
}
