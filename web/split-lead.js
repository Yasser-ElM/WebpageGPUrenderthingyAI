// The lead of a split room: brings the helpers in, shares the model's layers out, and answers everyone's chats.
// The engine itself is in /split. This file only decides who is in the group and which chat runs when.
import { CONTEXT, Chat, Group, lively } from "./split/group.js";
import { Link, LeftError, invite } from "./split/link.js";

export const GB = 2 ** 30;
const REPORT_EVERY = 1000, GONE_MS = 15_000, STEADY_MS = 5 * 60_000, JOIN_MS = 3000, DOWNLOAD_MS = 30 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const within = (p, ms, what = "It took too long") => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(what)), ms); })]).finally(() => clearTimeout(t)); };

/**
 * One person's chat. Their page sends the whole conversation with every question, so that is what the model reads,
 * and nobody else's words can ever be in it. Whatever the group still remembers from last time isn't read again.
 */
export class RoomChat extends Chat {
  read(messages, max) {
    const { tok } = this.group, ask = tok.answer(), all = messages.map((m) => tok.message(m.role, m.content)), system = messages[0]?.role === "system" ? all.shift() : [];
    const size = () => system.length + ask.length + all.reduce((n, a) => n + a.length, 0);
    while (all.length > 2 && size() + max > CONTEXT) all.splice(0, 2); // forget the oldest question and its answer
    if (size() + 64 > CONTEXT) throw new Error("too long");
    const ids = [...system, ...all.flat(), ...ask]; let same = 0;
    if (this.tok === tok) while (same < this.ids.length && this.ids[same] === ids[same]) same++;
    this.done = Math.min(this.done, same, ids.length - 1); // at least one word has to be read to get the next
    this.tok = tok; this.ids = ids; this.reply = tok.reader(); this.written = 0;
  }
}

export class Lead {
  /** send(message) reaches the matchmaker. intro protects the introductions from it (introductions() in seal.js). onState() runs when something people can see changes. onFail(text) means this computer can't lead. */
  constructor({ device, offerGB, speed, modelId, smooth, send, intro, onState, onFail, slow }) {
    Object.assign(this, { modelId, smooth, send, intro, onState, onFail, slow, me: null, here: new Set(), peers: new Map(), chats: new Map(), jobs: new Map(), waiting: new Set(), phase: "waiting", missing: null, hostShort: false, progress: 0, served: 0, count: 0, stopped: false, quit: new AbortController() });
    this.group = new Group(device, { offer: offerGB * GB, speed, onChange: (left) => { if (left) this.left(left); this.report(); } });
  }

  // ---- who is in the group ----
  /** The matchmaker's list of helpers. */
  members(me, ids) { this.me = me; this.here = new Set(ids); this.reported = ""; this.tick(); if (this.phase === "waiting" && this.missing === null) this.build(); this.report(); }
  /** Brings in newcomers, and drops anyone the matchmaker hasn't known for a while (such as after a new room code). */
  tick() {
    this.group.smooth = this.smooth(); const now = Date.now();
    for (const [id, p] of this.peers) {
      if (this.here.has(id)) p.gone = 0; else if (!p.gone) p.gone = now; else if (now - p.gone > GONE_MS) { p.link?.close(); p.invite?.cancel(); this.peers.delete(id); }
    }
    for (const id of this.here) this.meet(id);
  }
  async meet(id) {
    let p = this.peers.get(id); if (!p) this.peers.set(id, p = { fails: 0, retryAt: 0 });
    if (this.stopped || p.busy || (p.link && !p.link.closed) || Date.now() < p.retryAt) return;
    p.busy = true; const n = ++this.count; let link; this.report();
    try {
      const mine = p.invite = await invite(); const reply = new Promise((r) => { p.answer = { n, r }; });
      this.send({ type: "signal", to: id, n, code: await this.intro.wrap(mine.code, `invite ${n}`) });
      link = new Link(await within(mine.accept(await this.intro.unwrap(await within(reply, 30_000), `reply ${n}`)), 20_000), this.slow);
      if (this.stopped) throw new LeftError();
      const ask = link.ask.bind(link); link.ask = (m, ...rest) => ask(m, ...rest).catch((e) => { if (m.do === "load" && !(e instanceof LeftError)) p.broken = true; throw e; });
      p.link = link; p.since = Date.now(); p.helper = await within(this.group.add(link), 15_000); if (this.group.ready) this.share(); else this.build();
    } catch { p.invite?.cancel(); link?.close(); this.strike(p); } finally { p.busy = false; p.answer = p.invite = null; this.report(); }
  }
  /** Each failure in a row doubles the wait before the next try, so one bad computer can't keep breaking the group. */
  strike(p) { p.fails++; p.retryAt = Date.now() + Math.min(300_000, 3000 * 2 ** p.fails); }
  signal({ from, n, code }) { const a = this.peers.get(from)?.answer; if (a?.n === n) a.r(code); }
  left(helper) {
    const p = [...this.peers.values()].find((x) => x.helper === helper);
    if (p) { p.helper = null; if (Date.now() - p.since > STEADY_MS) p.fails = 0; this.strike(p); }
    if (!this.group.ready) this.build();
  }

  // ---- sharing out the layers ----
  /**
   * Someone joined while the model is running. They load their part first, which nobody else notices. The group switches
   * over only when no answer is being written, however long that takes, so joining never touches anyone's answer.
   */
  async share() {
    this.joined = true; if (this.sharing) return; this.sharing = true; let fails = 0;
    try {
      while (this.joined && !this.stopped) {
        this.joined = false; await sleep(JOIN_MS); // people often arrive together
        if (!this.group.ready || this.building) return; // whoever is loading now looks again afterwards
        let go; try { go = await within(this.group.prepare(this.modelId, this.quit.signal), DOWNLOAD_MS); } catch {
          for (const p of this.peers.values()) if (p.broken) { p.broken = false; p.link?.close(); }
          if (++fails < 3) this.joined = true; continue;
        }
        while (go && this.jobs.size && !this.joined && !this.stopped && this.group.ready) await sleep(100);
        if (this.joined) continue; if (!go || this.stopped || !this.group.ready || this.building) return;
        this.group.ready = false; await this.build(); // no waiting between the check above and this
      }
    } finally { this.sharing = false; }
  }
  /** Loads the model as soon as the group has room for it, and again after a computer leaves. */
  async build() {
    this.again = true; if (this.building) return; this.building = true; let fails = 0;
    try {
      while (this.again && !this.stopped && !this.group.ready) {
        this.again = false; if (this.phase === "ready") this.phase = "loading"; this.progress = 0; this.report();
        try {
          // A room has more people than computers, so aim for four chats at once. The engine takes fewer if there is no room.
          await this.group.plan(this.modelId); if (!this.group.slots.length) this.group.slots = Array.from({ length: 4 }, () => ({ chat: null, busy: false }));
          await this.group.load(this.modelId, (shares, parts) => {
            if (this.stopped) throw new LeftError(); // this ends the download
            const all = parts.at(-1).to; this.phase = "loading"; this.missing = null; this.group.parts = parts; this.progress = parts.reduce((a, x, i) => a + (x.to - x.from) * shares[i], 0) / all; this.report();
          });
          this.phase = "ready"; this.missing = null; for (const go of [...this.waiting]) go(); if (this.group.helpers.some((h) => !(h.to > h.from))) this.share();
        } catch (e) {
          if (this.stopped) return;
          if (e.missing) { this.phase = "waiting"; this.missing = e.missing / GB; this.hostShort = /This computer/.test(e.message); continue; } // someone new joining sets `again`
          this.again = true; const broken = [...this.peers.values()].filter((p) => p.broken);
          if (broken.length) for (const p of broken) { p.broken = false; p.link?.close(); }
          else if (e instanceof LeftError) await sleep(200);
          else if (++fails === 3) { this.again = false; return this.onFail(e.message); }
          else await sleep(3000);
        } finally { this.report(); }
      }
    } finally { this.building = false; if (this.stopped) this.group.stage?.destroy(); }
  }

  // ---- telling the matchmaker, and through it the people in the room ----
  report() {
    if (this.stopped || !this.me) return; this.onState();
    if (this.timer && this.phase === this.told) return; clearTimeout(this.timer); this.told = this.phase;
    this.timer = setTimeout(() => { this.timer = null; if (this.stopped) return; const m = this.view(), text = JSON.stringify(m); if (text !== this.reported) { this.reported = text; this.send(m); } }, this.phase === "loading" ? REPORT_EVERY : 0);
  }
  view() {
    const g = this.group, held = this.phase === "waiting" ? null : g.parts, place = (id, from, to) => (held && to > from ? { id, state: "layers", from, to } : { id, state: "spare" });
    const places = [place(this.me, held?.[0].from, held?.[0].to), ...[...this.here].map((id) => { const p = this.peers.get(id); return p?.helper ? place(id, p.helper.from, p.helper.to) : { id, state: p?.fails >= 3 ? "unreachable" : "connecting" }; })];
    return { type: "group", phase: this.phase, missingGB: this.missing, progress: Math.round(this.progress * 100) / 100, chats: g.slots.length, layers: held?.at(-1).to ?? 0, places };
  }

  // ---- chats ----
  /** Answers one question. send() goes to the person who asked and nobody else. */
  async answer({ id, chat: who, messages, maxTokens }, send) {
    const max = Math.min(maxTokens ?? 400, 1024), stop = new AbortController(), { signal } = stop; this.jobs.set(id, stop); this.onState();
    let chat = this.chats.get(who); if (!chat) this.chats.set(who, chat = new RoomChat(this.group));
    const before = chat.turn, mine = chat.turn = (async () => {
      await before?.catch(() => {}); // an answer they just stopped may still be finishing its last word
      if (!this.group.ready) await this.loaded(signal);
      chat.read(messages, max); let n = 0, t0 = 0;
      const onText = (text) => { if (!n++) t0 = performance.now(); if (text) send({ type: "delta", text }); };
      for (;;) {
        try { await chat.answer({ max, onText, signal, choose: lively }); break; } catch (e) {
          if (!(e instanceof LeftError)) throw e;
          if (this.group.ready) await sleep(0); else await this.loaded(signal); // a computer left: carry on from the same word once the layers are shared out again
        }
      }
      this.served++; send({ type: "done", truncated: chat.written >= max, tokensPerSec: n > 1 ? (n - 1) * 1000 / (performance.now() - t0) : 0 });
    })();
    try { await mine; } catch { if (!signal.aborted) send({ type: "error" }); } finally { this.jobs.delete(id); this.onState(); }
  }
  loaded(signal) {
    signal.throwIfAborted();
    return new Promise((yes, no) => { const end = (f, v) => { this.waiting.delete(go); signal.removeEventListener("abort", off); f(v); }, go = () => end(yes), off = () => end(no, signal.reason); this.waiting.add(go); signal.addEventListener("abort", off); if (this.group.ready) go(); });
  }
  cancel(id) { this.jobs.get(id)?.abort(); }
  /** The matchmaker connection dropped, so nobody is listening to these answers any more. */
  cancelAll() { for (const j of this.jobs.values()) j.abort(); }
  /** They closed the page: nothing of their chat stays here. */
  forget(who) { const chat = this.chats.get(who); if (!chat) return; this.chats.delete(who); (chat.turn ?? Promise.resolve()).catch(() => {}).then(() => { this.group.forget(chat); chat.ids = []; }); }

  stop() {
    if (this.stopped) return; this.stopped = true; this.quit.abort(); clearTimeout(this.timer); this.cancelAll(); this.chats.clear();
    for (const p of this.peers.values()) { p.invite?.cancel(); p.link?.close(); }
    if (!this.building) this.group.stage?.destroy();
  }
}
