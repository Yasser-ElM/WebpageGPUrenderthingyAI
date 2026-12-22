// The Host shares a model out between computers and walks each word through them. Helpers run their share.
import { openModel, HttpSource } from "./gguf.js";
import { BATCH, Stage, download, headBytes, layerBytes, memoryNeeds } from "./gpu.js";
import { Tokenizer } from "./tokenizer.js";
import { planSplit } from "./plan.js";
import { modelUrl } from "./models.js";
import { canHalve, invite, join, LeftError, Link } from "./link.js";

/** Word pieces remembered per chat. */
export const CONTEXT = 2048;
const LESS = 0.7; // after running out of memory, a computer tries again with this much of its share
const MAX_CHATS = 4; // chats held in graphics memory at once

/** 16-bit numbers halve every packet. They stop at 65504, so rare bigger values go in full. */
const small = (x, half) => half && canHalve && x.every((v) => Math.abs(v) < 65000);
const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("took too long")), ms))]);

/** What another computer says about itself, cut short: it's only shown on the page. */
const note = (x) => (typeof x === "string" ? x.slice(0, 200) : "");

/** Helper side: answers the Host's requests until the connection closes. */
export function help(link, device, { offer, speed, onLess, name = "", math, smooth = () => true, source = (id) => new HttpSource(modelUrl(id)), onState, onChat, slow } = {}) {
  let stage = null, model = null, id = null, job = null, epoch = 0, chain = Promise.resolve(), offered = null, next = null, before = null;
  link.send({ hello: 1, offer, speed, name, half: canHalve });
  let ahead = null; // stops a download for a coming change
  /** Opens the model and checks that this computer may be asked for these layers. */
  const check = async (m) => {
    if (!modelUrl(m.model)) throw new Error("This helper doesn't know that model");
    if (model === null || id !== m.model) { const x = await openModel(source(m.model)); model = x; id = m.model; }
    const { from, to, chats } = m, L = model.cfg.layers;
    if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < to && to <= L && Number.isInteger(chats) && chats > 0 && chats <= MAX_CHATS)) throw new Error("Bad layers");
    // Never use more memory than this computer can spare.
    const n = memoryNeeds(model.cfg, CONTEXT).working + layerBytes(model, CONTEXT, chats).slice(from, to).reduce((a, b) => a + b, 0);
    if (n > offer) throw new Error("That is more than this computer can hold");
  };
  const load = async (m) => {
    await check(m); const { from, to, chats } = m, L = model.cfg.layers;
    try {
      if (stage?.model !== model || !(await stage.refit({ from, to, chats }))) {
        stage?.destroy(); onState?.({ loading: 0, from, to, layers: L }); stage = new Stage(device, model, { from, to, ctx: CONTEXT, smooth: smooth(), chats, math }); let shown = 0;
        await stage.load((a, b) => { const p = a / b; if (p - shown < 0.01 && p < 1) return; shown = p; onState?.({ loading: p, from, to, layers: L }); link.send({ re: m.id, progress: p }); }, job.signal);
      }
    } catch (e) { stage?.destroy(); stage = null; if (e.oom) { offer *= LESS; onLess?.(offer); link.send({ less: offer }); } throw e; }
    onState?.({ ready: true, from, to, layers: L }); return { about: stage.about() };
  };
  /** Downloads layers this computer is about to get, while it carries on with the ones it has. */
  const fetchAhead = async (m) => {
    ahead?.abort(); const mine = ahead = new AbortController();
    try { await check(m); await download(model, m, mine.signal); link.send({ re: m.id }); } catch (e) { link.send({ re: m.id, error: e.message }); }
  };
  /** Runs a batch, then passes it straight to the next helper, or back to the Host if this is the last one. */
  const run = async (m) => {
    if (m.epoch !== epoch) return; // left over from before the layers were last shared out
    const fail = (error, route = false) => link.send({ failed: m.job, error, route });
    try {
      if (!stage || !m.data) throw new Error("Not loaded yet");
      stage.smooth = smooth(); const t = performance.now(), out = await stage.run(m.data, m.P, !m.left && m.give !== "all" ? "last" : "all", m.chat), ms = [...(Array.isArray(m.ms) ? m.ms : []), performance.now() - t];
      onState?.({ words: m.data.length / model.cfg.dim });
      if (!m.left) return link.send({ finished: m.job, ms }, m.give === "none" ? null : out, small(out, m.half));
      if (!next || next.closed) return fail("The next computer can't be reached directly", true);
      next.send({ do: "run", job: m.job, P: m.P, left: m.left - 1, give: m.give, chat: m.chat, epoch, half: m.half, ms }, out, small(out, m.half));
    } catch (e) { fail(e.message); }
  };
  const todo = {
    async load(m) { job = new AbortController(); epoch = -1; const r = await load(m); epoch = m.epoch; return r; },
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
    if (m.show) return onChat?.(m);
    if (m.do === "fetch") return void fetchAhead(m);
    chain = chain.then(async () => {
      if (link.closed) return; if (m.do === "run") return run(m);
      try { if (!Object.hasOwn(todo, m.do)) throw new Error("Unknown request"); const r = await todo[m.do](m); link.send({ re: m.id, ...r }); } catch (e) { link.send({ re: m.id, error: e.message }); }
    });
  };
  link.onclose = () => { job?.abort(); ahead?.abort(); next?.close(); before?.close(); offered?.cancel(); chain.then(() => stage?.destroy()); onState?.({ left: true }); };
}

/** Host side. */
export class Group {
  constructor(device, { offer, speed, math, source = (id) => new HttpSource(modelUrl(id)), half = true, onChange, onAsk, onStop } = {}) { Object.assign(this, { device, offer, speed, math, source, half, onChange, onAsk, onStop, smooth: true, helpers: [], slots: [], queue: [], epoch: 0, turn: Promise.resolve(), ready: false, jobs: new Map(), jobCount: 0, direct: false }); }

  /** Adds a helper once it has said how much memory it has to spare. */
  add(link) {
    return new Promise((yes, no) => {
      const h = { link, name: `Helper ${this.count = (this.count ?? 0) + 1}` };
      link.onmessage = (m) => {
        if (m.lost) { if (!h.next) return; for (const j of this.jobs.values()) j.no(Object.assign(new Error("Two helpers lost touch"), { route: true })); this.jobs.clear(); h.next = null; this.direct = this.line?.length < 2; this.onChange?.(); return; }
        const j = this.jobs.get(m.finished ?? m.failed);
        if (j) { if (m.finished ? j.last !== h : !j.path.includes(h)) return; // only computers working on a job may report on it
          this.jobs.delete(j.id); return m.finished ? j.yes(m) : j.no(Object.assign(new Error(String(m.error).slice(0, 300)), { route: !!m.route })); }
        if (h.offer && typeof m.ask === "string") return this.onAsk?.(h, m.ask);
        if (h.offer && m.stop) return this.onStop?.(h);
        if (h.offer && m.less > 0 && m.less < h.offer) { h.offer = m.less; return this.onChange?.(); }
        if (!m.hello || !(m.offer > 0 && m.offer <= 2 ** 40) || h.offer) return;
        h.offer = m.offer; h.speed = m.speed > 0 && m.speed < 1e5 ? m.speed : undefined; h.gpu = note(m.name); h.half = !!m.half; this.helpers.push(h); this.onChange?.(); yes(h);
      };
      link.onclose = () => {
        no(new LeftError()); for (const j of this.jobs.values()) j.no(new LeftError()); this.jobs.clear(); const i = this.helpers.indexOf(h); if (i < 0) return;
        this.helpers.splice(i, 1); if (h.to > h.from) { this.ready = false; this.epoch++; } this.onChange?.(h);
      };
    });
  }

  /** Works out who would hold what. Reads only the model's header. */
  async plan(id, chats = 1) {
    if (this.id !== id) { this.model = await openModel(this.source(id)); this.tok = new Tokenizer(this.model.meta); this.id = id; this.ready = false; this.epoch++; }
    return planSplit(layerBytes(this.model, CONTEXT, chats), [this.offer, ...this.helpers.map((h) => h.offer)], { hostExtra: headBytes(this.model), working: memoryNeeds(this.model.cfg, CONTEXT).working, speeds: [this.speed, ...this.helpers.map((h) => h.speed)] });
  }

  /** The plan with room for as many chats at once as fit, `chats` at most. With less, people take turns and chats are re-read when they swap. */
  async fit(id, chats) { let parts = await this.plan(id, chats); while (parts.missing && chats > 1) parts = await this.plan(id, --chats); return { parts, chats }; }

  /**
   * Someone joined a group that is already running. Newcomers load the layers they would get, and nothing changes for the
   * others, so answers carry on. True means everything is in place, and load(id) shares the layers out in a moment.
   */
  async prepare(id, signal) {
    const { chats } = this.stage, has = (h) => h.to > h.from, was = this.helpers, fresh = was.filter((h) => !has(h)); let line = was.filter(has);
    // Newcomers go wherever the others can keep the layers they have, so those have nothing to download.
    const missing = (parts, order) => order.reduce((n, h, i) => { const { from, to } = parts[i + 1]; return n + (has(h) ? to - from - Math.max(0, Math.min(to, h.to) - Math.max(from, h.from)) : 0); }, 0);
    const model = this.model, layers = layerBytes(model, CONTEXT, chats), about = { hostExtra: headBytes(model), working: memoryNeeds(model.cfg, CONTEXT).working };
    const share = (order) => planSplit(layers, [this.offer, ...order.map((h) => h.offer)], { ...about, speeds: [this.speed, ...order.map((h) => h.speed)] });
    for (const h of fresh) {
      let best = null; for (let at = line.length; at >= 0; at--) { const order = line.toSpliced(at, 0, h), parts = share(order); if (parts.missing) return false; const cost = missing(parts, order); if (!best || cost < best.cost) best = { order, cost }; }
      line = best?.order ?? line;
    }
    this.helpers = line; const parts = share(line), of = (i) => parts[i + 1]; if (parts.missing || !line.some((h, i) => !has(h) && has(of(i)))) return false;
    await Promise.all([parts[0].from >= this.stage.from && parts[0].to <= this.stage.to ? 0 : download(model, { ...parts[0], host: true }, signal), ...line.map((h, i) => {
      const { from, to } = of(i); if (from === to || (has(h) && from >= h.from && to <= h.to)) return 0;
      return h.link.ask({ do: has(h) ? "fetch" : "load", model: id, from, to, chats, epoch: -1 });
    })]);
    return true;
  }

  /** Every computer downloads its own layers. Anyone already holding the right ones keeps them. Someone who already has more than their part just lets go of the rest. */
  async load(id, onProgress) {
    const { parts, chats } = await this.fit(id, this.id === id && this.slots.length ? this.slots.length : Math.min(MAX_CHATS, 1 + this.helpers.length));
    if (parts.missing) throw Object.assign(new Error(parts.host ? "This computer doesn't have enough graphics memory for its part: it holds the word list and picks the words." : `The group needs about ${(parts.missing / 2 ** 30).toFixed(1)} GB more memory.`), { missing: parts.missing });
    this.ready = false; for (const j of this.jobs.values()) j.no(new LeftError()); this.jobs.clear(); // answers being written pause here
    const epoch = ++this.epoch, members = [...this.helpers], shares = parts.map(() => 0), tell = (i, p) => { shares[i] = p; onProgress?.(shares, parts); };
    const mine = () => this.alone(async () => {
      try {
        if (this.stage?.model !== this.model || !(await this.stage.refit({ ...parts[0], chats }))) {
          this.stage?.destroy(); this.stage = new Stage(this.device, this.model, { ...parts[0], ctx: CONTEXT, host: true, smooth: this.smooth, chats, math: this.math }); await this.stage.load((a, b) => tell(0, a / b));
        }
      } catch (e) { this.stage?.destroy(); this.stage = null; if (e.oom) this.offer *= LESS; throw e; }
      tell(0, 1);
    });
    const results = await Promise.allSettled([mine(), ...members.map(async (h, i) => {
      const { from, to } = parts[i + 1]; if (from === to) { Object.assign(h, { from, to }); return tell(i + 1, 1); }
      Object.assign(h, { from, to }); h.about = note((await h.link.ask({ do: "load", model: id, from, to, chats, epoch }, null, false, (p) => tell(i + 1, p))).about); tell(i + 1, 1);
    })]);
    const bad = results.find((r) => r.status === "rejected"); if (bad) throw bad.reason;
    if (epoch !== this.epoch || members.some((h) => h.link.closed)) throw new LeftError();
    if (this.slots.length !== chats) this.slots = Array.from({ length: chats }, () => ({ chat: null, busy: false }));
    this.line = members.filter((h) => h.to > h.from); this.parts = parts; this.ready = true; this.connect(); this.onChange?.(); this.seat();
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
      const id = ++this.jobCount; this.jobs.set(id, { id, last, path: first === last ? [first] : this.line, yes, no }); first.link.send({ do: "run", job: id, epoch: this.epoch, half: this.half && this.line.every((h) => h.half), ...m }, x, small(x, this.half && first.half));
    });
  }
  /** Numbers from another computer are only used if they look right. */
  checked(r, h, length) { if (r.data?.length !== length || !r.data.every(Number.isFinite)) { h.link.close(); throw new Error(`${h.name} sent back broken numbers and was removed`); } return r.data; }

  /** The graphics card's working space fits one batch at a time, so chats take turns here. While one is with the helpers, another can use it. */
  alone(work) { const r = this.turn.then(work); this.turn = r.catch(() => {}); return r; }

  /** Gives waiting chats a free memory slot, their old one if possible. */
  seat() {
    if (!this.ready) return;
    this.queue = this.queue.filter(({ chat, yes }) => {
      const free = this.slots.filter((s) => !s.busy), s = free.find((s) => s.chat === chat) ?? free.find((s) => !s.chat) ?? free.sort((a, b) => a.used - b.used)[0]; if (!s) return true;
      if (s.chat !== chat) { s.chat = chat; chat.done = 0; } s.busy = true; yes(s); return false;
    });
  }
  /** Forgets someone's chat. */
  forget(chat) { for (const s of this.slots) if (s.chat === chat) s.chat = null; }

  /**
   * Walks words through every computer. Returns the scores for the next word if `last`.
   * `spent` is the maths time of each computer in line, this one first.
   * Otherwise it doesn't wait: the next batch can start here while the helpers are still on this one.
   */
  async step(ids, P, last, slot, unfinished) {
    const d = this.model.cfg.dim, line = this.line, n = line.length, chat = this.slots.indexOf(slot), epoch = this.epoch, t0 = performance.now(), spent = [0, ...line.map(() => 0)];
    const theirs = (m, i) => { [m.ms].flat().slice(0, n - i).forEach((v, k) => { if (v > 0 && v < 1e6) spent[i + 1 + k] = +v; }); };
    const here = (work) => this.alone(async () => { if (epoch !== this.epoch || !this.ready) throw new LeftError(); this.stage.smooth = this.smooth; const t = performance.now(), r = await work(); spent[0] += performance.now() - t; return r; });
    const done = (scores) => ({ scores, spent, total: performance.now() - t0, gpu: spent.reduce((a, b) => a + b, 0) });
    if (!n) { const s = await here(() => this.stage.run(this.stage.embed(ids), P, last ? "scores" : "last", chat)); return last ? done(s) : null; }
    let x = await here(() => this.stage.run(this.stage.embed(ids), P, "all", chat));
    const give = last ? "last" : "none"; // only the last word's numbers are needed at the end
    if (this.direct) {
      const r = this.job(line[0], line[n - 1], { P, left: n - 1, give, chat }, x); if (!last) { r.catch(() => {}); unfinished.push(r); return null; }
      const m = await r; x = this.checked(m, line[n - 1], d); theirs(m, 0);
    } else for (let i = 0; i < n; i++) {
      const h = line[i], end = i === n - 1, m = await this.job(h, h, { P, left: 0, give: end ? give : "all", chat }, x); theirs(m, i);
      if (!end) x = this.checked(m, h, x.length); else if (last) x = this.checked(m, h, d);
    }
    if (!last) return null;
    return done(await here(() => this.stage.pick(x)));
  }
}

/** One person's chat. Nobody else's words are ever part of it. */
export class Chat {
  constructor(group) { Object.assign(this, { group, ids: [], done: 0, epoch: -1, stats: null }); }

  /** Adds a message. Old messages are forgotten when the memory is nearly full. */
  say(text) {
    const { tok } = this.group; if (this.tok !== tok) { this.tok = tok; this.ids = []; this.done = 0; } // a different model starts afresh
    const system = tok.message("system", "You are a helpful assistant. Keep answers concise."), ask = [...tok.message("user", text), ...tok.answer()];
    if (system.length + ask.length + 64 > CONTEXT) throw new Error("That message is too long");
    if (this.ids.length && !tok.stop.has(this.ids.at(-1))) this.ids.push(tok.end);
    if (!this.ids.length || this.ids.length + ask.length + 256 > CONTEXT) { this.ids = [...system, ...ask]; this.done = 0; } else this.ids.push(...tok.encode("\n"), ...ask);
    this.reply = tok.reader(); this.written = 0;
  }

  /**
   * Writes the answer word by word, at the same time as other people's. If a computer leaves it throws LeftError and
   * keeps everything written so far. After load() works again, calling answer() again carries on from the same word.
   */
  async answer({ max = 400, onText, signal, choose = best } = {}) {
    const g = this.group; signal?.throwIfAborted(); if (!g.ready) throw new LeftError();
    const slot = await new Promise((yes, no) => { const w = { chat: this, yes }; g.queue.push(w); signal?.addEventListener("abort", () => { g.queue = g.queue.filter((x) => x !== w); no(signal.reason); }, { once: true }); g.seat(); });
    try {
      while (this.written < max && this.ids.length < CONTEXT) {
        signal?.throwIfAborted(); if (!g.ready || g.slots.indexOf(slot) < 0) throw new LeftError();
        const { epoch } = g; if (this.epoch !== epoch) { this.epoch = epoch; this.done = 0; }
        let out; const unfinished = [];
        try {
          for (let at = this.done; at < this.ids.length; at += BATCH) { const part = this.ids.slice(at, at + BATCH); out = await g.step(part, at, at + part.length === this.ids.length, slot, unfinished); signal?.throwIfAborted(); }
          await Promise.all(unfinished);
        } catch (e) {
          if (!e.route) throw e; // two helpers lost touch with each other: go through the Host and do this part again
          g.direct = false; for (const h of g.line) h.stale = true; g.onChange?.(); continue;
        }
        if (g.epoch !== epoch) throw new LeftError(); this.done = this.ids.length; this.stats = out;
        const id = choose(out.scores); this.ids.push(id); this.written++;
        if (this.tok.stop.has(id)) return; onText?.(this.reply(id));
      }
    } finally { slot.busy = false; slot.used = performance.now(); g.seat(); }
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
