/**
 * Times the parts that don't need a graphics card, so two versions can be compared on the same computer.
 *   npx tsx scripts/parts-speed.ts [folder of the project, default this one]
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = path.resolve(process.argv[2] ?? "."), from = (f: string) => import(pathToFileURL(path.join(root, f)).href) as Promise<any>;
const { Hub } = await from("shared/hub.ts"), { Room, newRoom } = await from("shared/rooms.ts"), { KEY, box, question } = await from("shared/fake.ts"), seal = await from("web/seal.js");
const quant = await from("web/split/quant.js"), gguf = await from("web/split/gguf.js"), { Tokenizer } = await from("web/split/tokenizer.js"), { lively } = await from("web/split/group.js");
const MODEL = "gemma3-1b-it-q4f16_1-MLC", LOTS = Object.fromEntries(["perIpPerMin", "perConnPerMin", "maxInflightPerIp", "maxWorkersPerIp", "maxClientsPerIp", "maxMsgsPer10s", "maxWorkerMsgsPer10s"].map((k) => [k, 1e9]));
const show = (what: string, value: string) => console.log(`${what.padEnd(62)} ${value}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)), tick = () => new Promise((r) => setImmediate(r));
/** The middle of several tries, in ms. */
async function time(f: () => unknown, tries = 7) { const all = []; for (let i = 0; i < tries; i++) { const t = performance.now(); await f(); all.push(performance.now() - t); } return all.sort((a, b) => a - b)[tries >> 1]; }
console.log(root);

// ---- the matchmaker ----
function tab(hub: any, hello: object, on: (m: any) => void = () => {}) { const s = hub.connect({ send: (d: string) => on(JSON.parse(d)), close() {} }, "1.1.1.1"); s.message(JSON.stringify({ type: "hello", ...hello })); return s; }
{
  const hub = new Hub({ limits: LOTS, model: MODEL }), pieces = 300; let job: any, done: any; const w = tab(hub, { role: "worker", model: MODEL, key: KEY }, (m) => { if (m.type === "job") job = m; }); await tick();
  const c = tab(hub, { role: "client" }, (m) => { if (m.type === "routed") c.message(JSON.stringify(question(m))); if (m.type === "done") done?.(); }); await tick(); const b = box("x".repeat(90));
  const answer = async () => { for (let a = 0; a < 40; a++) { const end = new Promise((r) => (done = r)); c.message(JSON.stringify({ type: "chat", model: MODEL })); await tick(); const d = JSON.stringify({ type: "delta", id: job.id, box: b }); for (let i = 0; i < pieces; i++) w.message(d); w.message(JSON.stringify({ type: "done", id: job.id, box: b })); await end; } };
  await answer(); show("matchmaker: passing on one piece of an answer", `${((await time(answer)) * 1000 / 40 / pieces).toFixed(1)} µs`); hub.closeAll("x", "x"); hub.sweep();
}
{
  const { record } = await newRoom({ name: "x", model: MODEL }), room = new Room(record, { save() {}, report() {} }), hub = room.hub; hub.lim = { ...hub.lim, ...LOTS };
  for (let i = 0; i < 1000; i++) for (const h of ["queueWait", "ttft", "e2e"]) hub.metrics[h].observe(Math.random() * 5000);
  let heard = 0; for (let i = 0; i < 200; i++) hub.connect({ send() { heard++; }, close() {} }, "1.1.1.1").message('{"type":"hello","role":"client"}'); await sleep(50);
  const come = async () => { for (let i = 0; i < 40; i++) { const s = hub.connect({ send() {}, close() {} }, "1.1.1.1"); s.message(JSON.stringify({ type: "hello", role: "worker", model: MODEL, key: KEY })); await tick(); s.close(); } };
  await come(); show("matchmaker: a computer comes and goes, 200 people in the room", `${((await time(come)) / 40).toFixed(2)} ms`); hub.closeAll("x", "x"); hub.sweep();
}
// ---- sealed answers ----
{
  const helper = await seal.createHelper({ room: "r" });
  for (const rate of [25, 60, 120]) {
    const s = await seal.sealQuestion({ helper: helper.pub, room: "r", messages: [{ role: "user", content: "hi" }] }), out: any[] = [], chat = await helper.open(s, (m: any) => out.push(m)), t0 = performance.now(); let late = 0;
    for (let i = 0; i < rate; i++) { while (performance.now() - t0 < (i * 1000) / rate) await sleep(1); chat.say("word "); } await chat.end({ truncated: false }); let text = ""; for (const m of out) { const o = await s.open(m.box); text += o.t ?? ""; }
    if (text !== "word ".repeat(rate)) throw new Error("text lost"); void late; show(`sealed messages for one second of answer at ${rate} words/s`, `${out.length}, ${(out.reduce((n, m) => n + JSON.stringify(m).length, 0) / 1024).toFixed(1)} KB`);
  }
}
show("working out a room code's keys", `${(await time(() => seal.codeKeys("ABCD-EFGH-JKLM"), 5)).toFixed(0)} ms`);
// ---- loading a split model ----
{
  const cols = 4096, rows = 4096; // 16.8 million weights, about one big piece of Qwen3 8B
  for (const [type, name] of [[12, "Q4_K"], [2, "Q4_0"], [14, "Q6_K"], [8, "Q8_0"]] as const) {
    const g = gguf.GGML[type], buf = new Uint8Array(((cols * rows) / g.block) * g.bytes); for (let i = 0; i < buf.length; i++) buf[i] = (i * 2654435761) >>> 24;
    const t = { name: "t", cols, rows, type, bytes: buf.length }, ms = await time(() => (quant.unzip ? quant.unzip(quant.gpuFormat(type), quant.toGpu(t, buf.buffer)) : quant.toGpu(t, buf.buffer)), 5); show(`getting ${name} weights ready for the card`, `${(buf.length / 1e6 / ms).toFixed(2)} GB/s`);
  }
  // A header as big as Qwen3's: 151,936 words and 151,387 merges.
  const parts: Buffer[] = [], u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); }, u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); }, str = (s: string) => { const b = Buffer.from(s); u64(b.length); parts.push(b); };
  const words = Array.from({ length: 151_936 }, (_, i) => i < 256 ? "abcdefghijklmnopqrstuvwxyz"[i % 26] + (i > 25 ? i : "") : `Ġw${i.toString(36)}`), merges = Array.from({ length: 151_387 }, (_, i) => `Ġw${i.toString(36)} ${i % 97}`); words[151_644] = "<|im_start|>"; words[151_645] = "<|im_end|>";
  parts.push(Buffer.from("GGUF")); u32(3); u64(1); u64(11); const kv = (k: string, type: number, put: () => void) => { str(k); u32(type); put(); }, list = (type: number, a: any[], put: (x: any) => void) => () => { u32(type); u64(a.length); a.forEach(put); };
  kv("general.architecture", 8, () => str("qwen3")); for (const [k, v] of [["block_count", 36], ["embedding_length", 4096], ["feed_forward_length", 12288], ["attention.head_count", 32]] as const) kv(`qwen3.${k}`, 4, () => u32(v));
  kv("tokenizer.ggml.model", 8, () => str("gpt2")); kv("tokenizer.ggml.pre", 8, () => str("qwen2")); kv("tokenizer.ggml.tokens", 9, list(8, words, str)); kv("tokenizer.ggml.token_type", 9, list(5, words, () => u32(1))); kv("tokenizer.ggml.merges", 9, list(8, merges, str)); kv("tokenizer.ggml.eos_token_id", 4, () => u32(151_645));
  str("token_embd.weight"); u32(2); u64(4096); u64(151_936); u32(12); u64(0); const header = Buffer.concat(parts), file = Buffer.concat([header, Buffer.alloc(40 << 20)]);
  let read = 0, model: any; const source = { async read(o: number, n: number) { read += n; return new Uint8Array(file.subarray(o, o + n)).buffer; } }; const ms = await time(async () => { read = 0; model = await gguf.openModel(source); }, 5);
  show(`opening a model with a ${(header.length / 2 ** 20).toFixed(1)} MB header`, `${ms.toFixed(0)} ms, downloads ${(read / 2 ** 20).toFixed(0)} MB`); show("getting its word list ready", `${(await time(() => new Tokenizer(model.meta), 5)).toFixed(0)} ms`);
  const scores = Float32Array.from({ length: 151_936 }, () => Math.random() * 20 - 10); show("picking the next word", `${((await time(() => { for (let i = 0; i < 100; i++) lively(scores); })) / 100).toFixed(2)} ms`);
}
process.exit(0);
