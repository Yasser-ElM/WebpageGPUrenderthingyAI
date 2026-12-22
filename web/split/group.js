// The Host shares a model out between computers and walks each word through them. Helpers run their share.
import { openModel, HttpSource } from "./gguf.js";
import { BATCH, Stage, headBytes, layerBytes, memoryNeeds } from "./gpu.js";
import { Tokenizer } from "./tokenizer.js";
import { planSplit } from "./plan.js";
import { modelUrl } from "./models.js";
import { canHalve, invite, join, LeftError, Link } from "./link.js";

export const CONTEXT = 2048;

/** 16-bit numbers halve every packet. They stop at 65504, so rare bigger values go in full. */
const small = (x, half) => half && canHalve && x.every((v) => Math.abs(v) < 65000);
const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("took too long")), ms))]);

/** Helper side: answers the Host's requests until the connection closes. */
export function help(link, device, { offer, smooth = () => true, source = (id) => new HttpSource(modelUrl(id)), onState, onChat, slow } = {}) {
  let stage = null, model = null, id = null, job = null, chain = Promise.resolve(), offered = null, next = null, before = null;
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
    const s = new Stage(device, model, { from, to, ctx: CONTEXT, smooth: smooth() }); let shown = 0;
    try { await s.load((a, b) => { const p = a / b; if (p - shown < 0.01 && p < 1) return; shown = p; onState?.({ loading: p, from, to, layers: L }); link.send({ re: m.id, progress: p }); }, job.signal); } catch (e) { s.destroy(); throw e; }
    stage = s; onState?.({ ready: true, from, to, layers: L });
  };
  /** Runs a batch, then passes it straight to the next helper, or back to the Host if this is the last one. */
  const run = async (m) => {
    const fail = (error, route = false) => link.send({ failed: m.job, error, route });
    try {
      if (!stage || !m.data) throw new Error("Not loaded yet");
      stage.smooth = smooth(); const t = performance.now(), out = await stage.run(m.data, m.P, !m.left && m.give !== "all"), ms = (+m.ms || 0) + performance.now() - t;
      onState?.({ words: m.data.length / model.cfg.dim });
      if (!m.left) return link.send({ finished: m.job, ms }, m.give === "none" ? null : out, small(out, m.half));
      if (!next || next.closed) return fail("The next computer can't be reached directly", true);
      next.send({ do: "run", job: m.job, P: m.P, left: m.left - 1, give: m.give, half: m.half, ms }, out, small(out, m.half));
    } catch (e) { fail(e.message); }
  };
  const todo = {
    async load(m) { job = new AbortController(); await load(m); },
    // Three steps that connect two helpers directly. The Host only carries their codes.
    async offer() { const old = next; next = null; old?.close(); offered?.cancel(); offered = await invite(); return { code: offered.code }; },
    async join(m) {
      before?.close(); before = null; const j = await join(m.code);
      j.open.then((ch) => { before = new Link(ch, slow); before.onmessage = (x) => { if (x.do === "run") chain = chain.then(() => run(x)); }; if (link.closed) before.close(); }, () => {});
      return { code: j.reply };
    },
    async accept(m) { next = new Link(await within(offered.accept(m.code), 10000), slow); offered = null; const mine = next; mine.onclose = () => { if (next === mine) link.send({ lost: 1 }); }; },
  };
  link.onmessage = (m) => {
    if (m.chat) return onChat?.(m);
    chain = chain.then(async () => {
      if (link.closed) return; if (m.do === "run") return run(m);
      try { if (!Object.hasOwn(todo, m.do)) throw new Error("Unknown request"); const r = await todo[m.do](m); link.send({ re: m.id, ...r }); } catch (e) { link.send({ re: m.id, error: e.message }); }
    });
  };
  link.onclose = () => { job?.abort(); next?.close(); before?.close(); offered?.cancel(); chain.then(() => stage?.destroy()); onState?.({ left: true }); };
}

/** Host side. */
export class Group {
  constructor(device, { offer, source = (id) => new HttpSource(modelUrl(id)), half = true, onChange, onAsk } = {}) { Object.assign(this, { device, offer, source, half, onChange, onAsk, smooth: true, helpers: [], ids: [], done: 0, ready: false, stats: null, jobs: new Map(), jobCount: 0, direct: false }); }

  /** Adds a helper once it has said how much memory it offers. */
  add(link) {
    return new Promise((yes, no) => {
      const h = { link, name: `Helper ${this.count = (this.count ?? 0) + 1}` };
      link.onmessage = (m) => {
        if (m.lost) { for (const j of this.jobs.values()) j.no(Object.assign(new Error("Two helpers lost touch"), { route: true })); this.jobs.clear(); h.next = null; this.direct = this.line?.length < 2; this.onChange?.(); return; }
        const j = this.jobs.get(m.finished ?? m.failed);
        if (j) { if (m.finished && j.last !== h) return; this.jobs.delete(j.id); return m.finished ? j.yes(m) : j.no(Object.assign(new Error(String(m.error).slice(0, 300)), { route: !!m.route })); }
        if (h.offer && typeof m.ask === "string") return this.onAsk?.(h, m.ask);
        if (!m.hello || !(m.offer > 0) || h.offer) return;
        h.offer = m.offer; h.half = !!m.half; this.helpers.push(h); this.onChange?.(); yes(h);
      };
      link.onclose = () => {
        no(new LeftError()); for (const j of this.jobs.values()) j.no(new LeftError()); this.jobs.clear(); const i = this.helpers.indexOf(h); if (i < 0) return;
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
      this.stage?.destroy(); this.stage = null; const s = new Stage(this.device, this.model, { ...parts[0], ctx: CONTEXT, host: true, smooth: this.smooth });
      try { await s.load((a, b) => tell(0, a / b)); } catch (e) { s.destroy(); throw e; } this.stage = s; tell(0, 1);
    };
    const results = await Promise.allSettled([mine(), ...members.map(async (h, i) => {
      const { from, to } = parts[i + 1]; if (from === to) { Object.assign(h, { from, to, model: null }); return tell(i + 1, 1); }
      if (h.model !== id || h.from !== from || h.to !== to) { h.model = null; Object.assign(h, { from, to }); await h.link.ask({ do: "load", model: id, from, to }, null, false, (p) => tell(i + 1, p)); h.model = id; } tell(i + 1, 1);
    })]);
    const bad = results.find((r) => r.status === "rejected"); if (bad) throw bad.reason;
    if (members.some((h) => h.link.closed)) throw new LeftError();
    this.line = members.filter((h) => h.to > h.from); this.parts = parts; this.ready = true; this.connect(); this.onChange?.();
  }

  /** Connects each helper to the next one, so words skip the trip back here in between. Until that works, they come through the Host. */
  async connect() {
    const line = this.line; this.direct = line.length < 2; if (this.direct) return;
    try {
      await Promise.all(line.slice(1).map(async (b, i) => {
        const a = line[i]; if (a.next === b && !a.stale) return; a.next = null;
        const { code } = await a.link.ask({ do: "offer" }), r = await b.link.ask({ do: "join", code }); await a.link.ask({ do: "accept", code: r.code }); a.next = b; a.stale = false;
      }));
      if (this.line === line && this.ready) { this.direct = true; this.onChange?.(); }
    } catch { /* some networks block it: going through the Host still works */ }
  }

  /** Sends a batch off and resolves when `last` reports back. */
  job(first, last, m, x) {
    return new Promise((yes, no) => {
      if (first.link.closed || last.link.closed) return no(new LeftError());
      const id = ++this.jobCount; this.jobs.set(id, { id, last, yes, no }); first.link.send({ do: "run", job: id, half: this.half && this.line.every((h) => h.half), ...m }, x, small(x, this.half && first.half));
    });
  }
  /** Numbers from another computer are only used if they look right. */
  checked(r, h, length) { if (r.data?.length !== length || !r.data.every(Number.isFinite)) { h.link.close(); throw new Error(`${h.name} sent back broken numbers and was removed`); } return r.data; }

  /** Shows every helper something that happened in the chat. */
  tell(m, to = this.helpers) { for (const h of to) h.link.send(m).catch(() => {}); }

  /**
   * Walks words through every computer. Returns the scores for the next word if `last`.
   * Otherwise it doesn't wait: the next batch can start here while the helpers are still on this one.
   */
  async step(ids, P, last, unfinished) {
    this.stage.smooth = this.smooth; const d = this.model.cfg.dim, t0 = performance.now(), line = this.line, n = line.length; let x = await this.stage.run(this.stage.embed(ids), P, last && !n), gpu = performance.now() - t0;
    const give = last ? "last" : "none"; // only the last word's numbers are needed at the end
    if (n && this.direct) {
      const r = this.job(line[0], line[n - 1], { P, left: n - 1, give }, x); if (!last) { r.catch(() => {}); unfinished.push(r); return null; }
      const m = await r; x = this.checked(m, line[n - 1], d); gpu += +m.ms || 0;
    } else for (let i = 0; i < n; i++) {
      const h = line[i], end = i === n - 1, m = await this.job(h, h, { P, left: 0, give: end ? give : "all" }, x); gpu += +m.ms || 0;
      if (!end) x = this.checked(m, h, x.length); else if (last) x = this.checked(m, h, d);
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
      let scores; const unfinished = [];
      try {
        for (let at = this.done; at < this.ids.length; at += BATCH) { const part = this.ids.slice(at, at + BATCH); scores = await this.step(part, at, at + part.length === this.ids.length, unfinished); signal?.throwIfAborted(); }
        await Promise.all(unfinished);
      } catch (e) {
        if (!e.route) throw e; // two helpers lost touch with each other: go through the Host and do this part again
        this.direct = false; for (const h of this.line) h.stale = true; this.onChange?.(); continue;
      }
      if (!this.ready) throw new LeftError(); this.done = this.ids.length;
      const id = choose(scores); this.ids.push(id); this.written++;
      if (this.tok.stop.has(id)) return; onText?.(this.reply(id));
    }
  }
}

/** Always the likeliest word, so the same question gets the same answer. */
export function best(s) { let m = 0; for (let i = 1; i < s.length; i++) if (s[i] > s[m]) m = i; return m; }
/** A bit of chance among the likely words, which reads more naturally. */
export function lively(s, heat = 0.7, topP = 0.9) {
  const top = []; // the 40 likeliest, without sorting the whole vocabulary for every word
  for (let i = 0; i < s.length; i++) { if (top.length === 40 && s[i] <= top[39][0]) continue; let j = top.length; while (j && top[j - 1][0] < s[i]) j--; top.splice(j, 0, [s[i], i]); if (top.length > 40) top.pop(); }
  const w = top.map(([v]) => Math.exp((v - top[0][0]) / heat)), all = w.reduce((a, b) => a + b, 0);
  let keep = 0, sum = 0; while (keep < w.length && sum < topP * all) sum += w[keep++];
  let r = Math.random() * sum; for (let i = 0; i < keep; i++) if ((r -= w[i]) <= 0) return top[i][1]; return top[0][1];
}
