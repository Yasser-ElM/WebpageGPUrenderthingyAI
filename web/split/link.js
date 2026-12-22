// A direct connection between two browsers (WebRTC), and a small message format on top of it.
const CHUNK = 64 * 1024;

/** Sends messages that may carry numbers. `pipe` is a WebRTC data channel, or anything shaped like one. */
export class Link {
  /** delay (ms, one way) and mbps make a fast connection behave like a slow one, for testing. */
  constructor(pipe, { delay = 0, mbps = 0 } = {}) {
    Object.assign(this, { pipe, delay, mbps, waiting: new Map(), next: 1, closed: false, onmessage: null, onclose: null, line: 0 });
    pipe.binaryType = "arraybuffer";
    pipe.onmessage = ({ data }) => { try { this.take(data); } catch { this.close(); } };
    pipe.onclose = () => this.close();
  }
  take(data) {
    if (typeof data === "string") {
      if (this.head || data.length > 16384) throw new Error("bad message");
      const m = JSON.parse(data), n = m.bytes ?? 0; if (!Number.isInteger(n) || n < 0 || n > 64 << 20) throw new Error("bad size");
      if (!n) return this.deliver(m); this.head = m; this.body = new Uint8Array(n); this.got = 0; return;
    }
    if (!this.head || this.got + data.byteLength > this.body.length) throw new Error("bad data");
    this.body.set(new Uint8Array(data), this.got); this.got += data.byteLength;
    if (this.got === this.body.length) { const m = this.head; this.head = null; m.data = unpack(this.body.buffer, m.half); this.deliver(m); }
  }
  deliver(m) {
    const w = m.re && this.waiting.get(m.re);
    if (w && m.progress !== undefined) return w.progress?.(m.progress);
    if (w) { this.waiting.delete(m.re); return m.error ? w.no(new Error(String(m.error).slice(0, 300))) : w.yes(m); }
    if (!m.re) this.onmessage?.(m);
  }
  async send(m, data, half = false) {
    const bytes = data ? pack(data, half) : null, text = JSON.stringify(bytes ? { ...m, bytes: bytes.length, half } : m);
    // Messages wait their turn on the pretend slow line, then travel for `delay`.
    if (this.delay || this.mbps) { const now = performance.now(); this.line = Math.max(now, this.line) + (this.mbps ? ((bytes?.length ?? 0) + text.length) * 8 / this.mbps / 1000 : 0); await new Promise((r) => setTimeout(r, this.line - now + this.delay)); }
    if (this.closed) return;
    this.pipe.send(text); if (bytes) for (let i = 0; i < bytes.length; i += CHUNK) this.pipe.send(bytes.subarray(i, i + CHUNK));
  }
  /** Sends a request and waits for the answer. */
  ask(m, data, half, progress) {
    if (this.closed) return Promise.reject(new LeftError());
    const id = this.next++;
    return new Promise((yes, no) => { this.waiting.set(id, { yes, no, progress }); this.send({ ...m, id }, data, half).catch(() => this.close()); });
  }
  close() {
    if (this.closed) return; this.closed = true; try { this.pipe.close(); } catch { /* already gone */ }
    for (const w of this.waiting.values()) w.no(new LeftError()); this.waiting.clear(); this.onclose?.();
  }
}
/** The computer at the other end is gone. */
export class LeftError extends Error { constructor() { super("A computer left the group"); } }

/** Half-size packets lose a little precision. Not every browser can make them. */
export const canHalve = typeof Float16Array !== "undefined";
function pack(x, half) { const a = half ? new Float16Array(x) : x; return new Uint8Array(a.buffer, a.byteOffset, a.byteLength); }
function unpack(buf, half) { if (half && !canHalve) throw new Error("bad format"); return half ? new Float32Array(new Float16Array(buf)) : new Float32Array(buf); }

// ---- Introductions. Two browsers swap one code each way, then talk directly. ----
const ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] }; // tells a browser its own public address

const squash = async (s, S) => new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new S("deflate-raw"))).arrayBuffer());
const toCode = async (d) => btoa(String.fromCharCode(...await squash(JSON.stringify(d), CompressionStream))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
async function fromCode(code, type) {
  let d; try { d = JSON.parse(new TextDecoder().decode(await squash(Uint8Array.from(atob(code.trim().replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)), DecompressionStream))); } catch { /* below */ }
  if (d?.type !== type) throw new Error("That code isn't right. Copy the whole code and try again."); return d;
}
/** Waits until the browser has found its addresses, or 4 seconds. */
const settled = (pc) => new Promise((r) => { if (pc.iceGatheringState === "complete") return r(); pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r()); setTimeout(r, 4000); });
const opened = (pc, ch) => new Promise((yes, no) => {
  // "disconnected" often heals by itself, "failed" does not.
  pc.addEventListener("connectionstatechange", () => { if (pc.connectionState === "failed") { ch?.close(); no(new Error("The two computers couldn't reach each other. Some networks block direct connections.")); } });
  if (ch.readyState === "open") yes(ch); else ch.addEventListener("open", () => yes(ch), { once: true });
});

/** Host side: makes an invite code, then finishes with the helper's reply code. */
export async function invite() {
  const pc = new RTCPeerConnection(ICE), ch = pc.createDataChannel("split"); const open = opened(pc, ch); open.catch(() => {});
  await pc.setLocalDescription(); await settled(pc);
  return { code: await toCode(pc.localDescription), accept: async (reply) => { await pc.setRemoteDescription(await fromCode(reply, "answer")); return open; }, cancel: () => pc.close() };
}
/** Helper side: takes the invite code, gives back a reply code. */
export async function join(code) {
  const offer = await fromCode(code, "offer"), pc = new RTCPeerConnection(ICE);
  const open = new Promise((r) => { pc.ondatachannel = (e) => r(e.channel); }).then((ch) => opened(pc, ch)); open.catch(() => {});
  await pc.setRemoteDescription(offer); await pc.setLocalDescription(); await settled(pc);
  return { reply: await toCode(pc.localDescription), open };
}
