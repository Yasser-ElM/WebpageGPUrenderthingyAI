// Works out how much of a model this computer can hold, and how fast it is, so nobody has to be asked.
// Browsers don't say how much graphics memory there is, so this tries: it fills a bit more each time and reads it all back.
// Too much gives an error, or reading suddenly gets slow because the rest spilled into ordinary memory.
import { openGpu, speedTest } from "./gpu.js";

const GB = 2 ** 30, CHUNK = 128 * 2 ** 20;
export const MOST = 24 * GB; // never tries for more than this
const SAFE = 0.9, SHARED_SAFE = 0.75; // how much of what worked to use. What other apps hold already is left out by the test itself
const OWN_RATE = 150;        // GB/s. Memory shared with the processor is slower than this on ordinary computers

const READ = `@group(0) @binding(0) var<storage, read> x: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> y: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) {
  let n = arrayLength(&x); var s = vec4u(); let b = g.x * 1024u; for (var i = b; i < min(b + 1024u, n); i++) { s += x[i]; }
  if (s.x + s.y + s.z + s.w == 1u) { y[0] = 1u; }
}`;

/** The part that touches the graphics card. Everything resolves to false or Infinity instead of throwing. */
export function gpuMemory(device) {
  const size = Math.floor(Math.min(CHUNK, device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) / 65536) * 65536, held = []; let lost = false, pipe, out;
  const gone = device.lost.then(() => { lost = true; }), orGone = (p) => Promise.race([p, gone]).catch(() => { lost = true; });
  return {
    chunk: size, get lost() { return lost; },
    /** Takes n more chunks and really fills them. */
    async take(n) {
      if (lost) return false; device.pushErrorScope("out-of-memory"); device.pushErrorScope("validation");
      const e = device.createCommandEncoder(), fresh = Array.from({ length: n }, () => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }));
      for (const b of fresh) e.clearBuffer(b); device.queue.submit([e.finish()]);
      const errors = [device.popErrorScope(), device.popErrorScope()]; await orGone(device.queue.onSubmittedWorkDone()); const bad = await orGone(Promise.all(errors)); held.push(...fresh);
      if (!lost && !bad.some(Boolean)) return true; this.drop(n); return false;
    },
    drop(n = held.length) { for (const b of held.splice(held.length - n)) b.destroy(); },
    /** Milliseconds to read everything held. */
    async read() {
      if (lost) return Infinity;
      pipe ??= device.createComputePipeline({ layout: "auto", compute: { module: device.createShaderModule({ code: READ }), entryPoint: "main" } }); out ??= device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
      const t = performance.now();
      for (const b of held) { // one job each, so the screen gets a turn in between
        const e = device.createCommandEncoder(), p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: b } }, { binding: 1, resource: { buffer: out } }] }));
        p.dispatchWorkgroups(Math.ceil(size / 2 ** 20)); p.end(); device.queue.submit([e.finish()]);
      }
      await orGone(device.queue.onSubmittedWorkDone()); return lost ? Infinity : performance.now() - t;
    },
  };
}

/**
 * Finds how many bytes fit. `limit(rate)` gives the most worth trying, once the first try has shown how fast the memory is.
 * `mem` is gpuMemory(), or a pretend one in tests.
 */
export async function probe(mem, limit, { ms = 6000 } = {}) {
  const end = performance.now() + ms; let held = 0, good = 0, best = 0, cap = Infinity;
  /** Grows by n chunks. False if they don't fit, or only by spilling into slower memory. */
  const grow = async (n) => {
    if (!(await mem.take(n))) return false; held += n; let rate = 0;
    for (let i = 0; i < 2 && rate <= best * 0.5; i++) rate = (held * mem.chunk) / 1e6 / Math.max(await mem.read(), 0.01); // another app can cause one slow reading, not two
    if (rate <= best * 0.5) { mem.drop(n); held -= n; return false; }
    best = Math.max(best, rate); good = held * mem.chunk; return true;
  };
  try {
    let step = 1, shrinking = false;
    while (performance.now() < end) {
      const n = Math.min(step, Math.floor(cap / mem.chunk) - held); if (n < 1) break;
      if (await grow(n)) { cap = Math.max(good, limit(best)); if (shrinking) { if (step === 1) break; step = Math.ceil(step / 2); } else step = Math.max(1, Math.floor(held / 4)); }
      else { if (mem.lost || step === 1) break; shrinking = true; step = Math.floor(n / 2) || 1; }
    }
  } finally { mem.drop(); }
  return mem.lost ? good / 2 : good; // the driver gave up: stay well away from there
}

/** Does the graphics chip have its own memory? If not, it uses the computer's, which everything else needs too. */
const own = (vendor, rate) => /nvidia/i.test(vendor) || (!/apple/i.test(vendor) && rate > OWN_RATE);
/** The most worth trying, in bytes. */
export const ceiling = ({ vendor = "", ramGB = 4, most = MOST }, rate) => (own(vendor, rate) ? most / SAFE : Math.min(most / SHARED_SAFE, (ramGB * GB) / 2));

/**
 * Takes a few seconds and gives the memory back afterwards. `most` is the most this computer could be asked for, in bytes.
 * @returns {Promise<{gb: number, speed: number}>} gigabytes it can safely hold, and gigabytes of weights it gets through a second
 */
export async function measure({ most = MOST } = {}) {
  const gpu = await openGpu(), { device, vendor, software } = gpu; // its own connection to the card, so a failure here breaks nothing else
  try {
    const speed = await speedTest(device), ramGB = navigator.deviceMemory || 4; // rounded and capped by the browser, and missing in some
    let safe = SHARED_SAFE, bytes = Math.min(GB, (ramGB * GB) / 8);
    if (!software) { const fits = await probe(gpuMemory(device), (rate) => { if (own(vendor, rate)) safe = SAFE; return ceiling({ vendor, ramGB, most }, rate); }); bytes = Math.min(most, safe * fits); }
    const gb = Math.floor((bytes / GB) * 10) / 10; if (!gb) throw new Error("There isn't enough free graphics memory right now. Close other apps or tabs that use it, then try again.");
    return { gb, speed: Math.round(speed * 10) / 10 || 0.1 };
  } finally { device.destroy(); }
}
