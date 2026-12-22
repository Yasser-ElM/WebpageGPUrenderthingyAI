// The Host shares a model out between computers and walks each word through them. Helpers run their share.
import { openModel, HttpSource } from "./gguf.js";
import { BATCH, Stage, headBytes, layerBytes, memoryNeeds } from "./gpu.js";
import { Tokenizer } from "./tokenizer.js";
import { planSplit } from "./plan.js";
import { modelUrl } from "./models.js";
import { canHalve, LeftError } from "./link.js";

export const CONTEXT = 2048;

/** Helper side: answers the Host's requests until the connection closes. */
export function help(link, device, { offer, source = (id) => new HttpSource(modelUrl(id)), onState } = {}) {
  let stage = null, model = null, id = null, job = null, chain = Promise.resolve();
  link.send({ hello: 1, offer, half: canHalve });
  const load = async (m) => {
    if (!modelUrl(m.model)) throw new Error("This helper doesn't know that model");
    if (model === null || id !== m.model) { model = await openModel(source(m.model)); id = m.model; }
    const { from, to } = m, L = model.cfg.layers;
    if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < to && to <= L)) throw new Error("Bad layers");
    // Never use more memory than this computer offered.
    const n = memoryNeeds(model.cfg, CONTEXT).working + layerBytes(model, CONTEXT).slice(from, to).reduce((a, b) => a + b, 0);
    if (n > offer) throw new Error("That is more than this computer offered");
    stage?.destroy(); stage = null; onState?.({ loading: 0, from, to, layers: L });
    const s = new Stage(device, model, { from, to, ctx: CONTEXT }); let shown = 0;
    try { await s.load((a, b) => { const p = a / b; if (p - shown < 0.01 && p < 1) return; shown = p; onState?.({ loading: p, from, to, layers: L }); link.send({ re: m.id, progress: p }); }, job.signal); } catch (e) { s.destroy(); throw e; }
    stage = s; onState?.({ ready: true, from, to, layers: L });
  };
  link.onmessage = (m) => {
    chain = chain.then(async () => {
      if (link.closed) return;
      try {
        if (m.do === "load") { job = new AbortController(); await load(m); link.send({ re: m.id }); }
        else if (m.do === "run") {
          if (!stage || !m.data) throw new Error("Not loaded yet");
          const t = performance.now(), out = await stage.run(m.data, m.P, !!m.last);
          onState?.({ words: m.data.length / model.cfg.dim }); link.send({ re: m.id, ms: performance.now() - t }, out, m.half);
        }
      } catch (e) { link.send({ re: m.id, error: e.message }); }
    });
  };
  link.onclose = () => { job?.abort(); chain.then(() => stage?.destroy()); onState?.({ left: true }); };
}

/** Host side. */
export class Group {
  constructor(device, { offer, source = (id) => new HttpSource(modelUrl(id)), half = false, onChange } = {}) { Object.assign(this, { device, offer, source, half, onChange, helpers: [], ids: [], done: 0, ready: false, stats: null }); }

  /** Adds a helper once it has said how much memory it offers. */
  add(link) {
    return new Promise((yes, no) => {
      const h = { link, name: `Helper ${this.count = (this.count ?? 0) + 1}` };
      link.onmessage = (m) => {
        if (!m.hello || !(m.offer > 0) || h.offer) return;
        h.offer = m.offer; h.half = !!m.half; this.helpers.push(h); this.onChange?.(); yes(h);
      };
      link.onclose = () => {
        no(new LeftError()); const i = this.helpers.indexOf(h); if (i < 0) return;
        this.helpers.splice(i, 1); if (h.to > h.from) { this.ready = false; this.done = 0; } this.onChange?.(h);
      };
    });
  }

  /** Works out who would hold what. Reads only the model's header. */
  async plan(id) {
    if (this.id !== id) { this.model = await openModel(this.source(id)); this.tok = new Tokenizer(this.model.meta); this.id = id; this.ready = false; this.ids = []; this.done = 0; }
    return planSplit(layerBytes(this.model, CONTEXT), [this.offer, ...this.helpers.map((h) => h.offer)], { hostExtra: headBytes(this.model), working: memoryNeeds(this.model.cfg, CONTEXT).working });
  }

  /** Every computer downloads its own layers. Anyone already holding the right ones keeps them. */
  async load(id, onProgress) {
    const parts = await this.plan(id);
    if (parts.missing) throw Object.assign(new Error(parts.host ? "This computer has to offer more memory: it holds the word list and picks the words." : `The group needs about ${(parts.missing / 2 ** 30).toFixed(1)} GB more memory.`), { missing: parts.missing });
    this.ready = false; this.done = 0; const members = [...this.helpers], shares = parts.map(() => 0), tell = (i, p) => { shares[i] = p; onProgress?.(shares, parts); };
    const mine = async () => {
      if (this.stage?.model === this.model && this.stage.from === parts[0].from && this.stage.to === parts[0].to) return tell(0, 1);
      this.stage?.destroy(); this.stage = null; const s = new Stage(this.device, this.model, { ...parts[0], ctx: CONTEXT, host: true });
      try { await s.load((a, b) => tell(0, a / b)); } catch (e) { s.destroy(); throw e; } this.stage = s; tell(0, 1);
    };
    const results = await Promise.allSettled([mine(), ...members.map(async (h, i) => {
      const { from, to } = parts[i + 1]; if (from === to) { Object.assign(h, { from, to, model: null }); return tell(i + 1, 1); }
      if (h.model !== id || h.from !== from || h.to !== to) { h.model = null; Object.assign(h, { from, to }); await h.link.ask({ do: "load", model: id, from, to }, null, false, (p) => tell(i + 1, p)); h.model = id; } tell(i + 1, 1);
    })]);
    const bad = results.find((r) => r.status === "rejected"); if (bad) throw bad.reason;
    if (members.some((h) => h.link.closed)) throw new LeftError();
    this.line = members.filter((h) => h.to > h.from); this.parts = parts; this.ready = true; this.onChange?.();
  }

  /** Walks words through every computer. Returns the scores for the next word if `last`. */
  async step(ids, P, last) {
    const d = this.model.cfg.dim, t0 = performance.now(), n = this.line.length; let x = await this.stage.run(this.stage.embed(ids), P, last && !n), gpu = performance.now() - t0;
    for (let i = 0; i < n; i++) {
      const h = this.line[i], small = this.half && h.half && canHalve && x.every((v) => Math.abs(v) < 65000), keepLast = i === n - 1; // only the last word's numbers are needed at the end
      const r = await h.link.ask({ do: "run", P, last: keepLast }, x, small);
      if (r.data?.length !== (keepLast ? d : x.length) || !r.data.every(Number.isFinite)) { h.link.close(); throw new Error(`${h.name} sent back broken numbers and was removed`); }
      x = r.data; gpu += r.ms || 0;
    }
    if (!last) return null;
    const t1 = performance.now(), scores = await this.stage.pick(x); gpu += performance.now() - t1;
    this.stats = { total: performance.now() - t0, gpu }; return scores;
  }

  /** Adds a message to the chat. Old messages are forgotten when the memory is nearly full. */
  say(text) {
    const system = this.tok.message("system", "You are a helpful assistant. Keep answers concise.");
    if (this.ids.length && !this.tok.stop.has(this.ids.at(-1))) this.ids.push(this.tok.end);
    const next = [...this.ids.length ? this.tok.encode("\n") : system, ...this.tok.message("user", text), ...this.tok.answer()];
    if (system.length + next.length + 64 > CONTEXT) throw new Error("That message is too long");
    if (this.ids.length + next.length + 256 > CONTEXT) { this.ids = [...system, ...this.tok.message("user", text), ...this.tok.answer()]; this.done = 0; } else this.ids.push(...next);
    this.reply = this.tok.reader(); this.written = 0;
  }

  /**
   * Writes the answer word by word. If a computer leaves it throws LeftError and keeps everything written so far.
   * After load() works again, calling answer() again re-reads the chat and carries on from the same word.
   */
  async answer({ max = 400, onText, signal, choose = best } = {}) {
    while (this.written < max && this.ids.length < CONTEXT) {
      signal?.throwIfAborted(); if (!this.ready) throw new LeftError();
      let scores;
      while (this.done < this.ids.length) {
        const part = this.ids.slice(this.done, this.done + BATCH), end = this.done + part.length === this.ids.length;
        scores = await this.step(part, this.done, end); if (!this.ready) throw new LeftError(); this.done += part.length; signal?.throwIfAborted();
      }
      const id = choose(scores); this.ids.push(id); this.written++;
      if (this.tok.stop.has(id)) return; onText?.(this.reply(id));
    }
  }
}

/** Always the likeliest word, so the same question gets the same answer. */
export function best(s) { let m = 0; for (let i = 1; i < s.length; i++) if (s[i] > s[m]) m = i; return m; }
/** A bit of chance among the likely words, which reads more naturally. */
export function lively(s, heat = 0.7, topP = 0.9) {
  const top = Array.from(s, (v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 40), w = top.map(([v]) => Math.exp((v - top[0][0]) / heat)), all = w.reduce((a, b) => a + b, 0);
  let keep = 0, sum = 0; while (keep < w.length && sum < topP * all) sum += w[keep++];
  let r = Math.random() * sum; for (let i = 0; i < keep; i++) if ((r -= w[i]) <= 0) return top[i][1]; return top[0][1];
}
