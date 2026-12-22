// Adds this computer to a split room. The matchmaker makes one computer the lead, the others are its helpers.
import { FATAL, connectRoom } from "./room.js";
import { stayAwake } from "./awake.js";
import { openGpu } from "./split/gpu.js";
import { help } from "./split/group.js";
import { Link, join } from "./split/link.js";
import { forModel } from "./lib.js";
import { createHelper, introductions } from "./seal.js";
import { GB, Lead, within } from "./split-lead.js";

const q = new URLSearchParams(location.search), slow = { delay: Math.min(1000, +q.get("delay") || 0), mbps: Math.max(0, +q.get("mbps") || 0) }; // for testing: pretend to be a slower connection

/** Same shape as createSharer in share.js. start() also takes what measure() found, and smooth(), which says whether to go easy on this computer. */
export function createSplitSharer({ room, model, keys, onState }) {
  const s = { phase: "off", text: "", progress: null, served: 0 }, title = document.title;
  let run = null; // everything that belongs to one press of the button
  const on = () => s.phase !== "off";
  const set = (phase, text, progress = null) => { Object.assign(s, { phase, text, progress }); document.title = phase === "asleep" ? "Paused: tab asleep" : title; onState(s); };

  /** What this computer is doing, in words. */
  function show() {
    const r = run; if (!r || !on()) return; if (!r.net?.ready) return s.phase === "asleep" ? undefined : set("away", "Lost the connection. Trying again...");
    const { lead, part } = r;
    if (lead) {
      s.served = lead.served;
      if (lead.phase === "loading") return set("loading", `Loading the model across the group: ${Math.round(lead.progress * 100)}%`, lead.progress);
      if (lead.phase === "ready") return set(lead.jobs.size ? "busy" : "on", lead.jobs.size ? `Your computer leads this room. Answering ${lead.jobs.size === 1 ? "a chat" : `${lead.jobs.size} chats`}...` : "Your computer leads this room. Waiting for a chat.");
      if (lead.missing === null) return set("loading", "Your computer leads this room. Reading how big the model is...");
      return set("on", lead.hostShort ? `The lead computer needs about ${gb(lead.missing)} more of its own. The room needs a computer with more graphics memory to lead it.` : `Your computer leads this room. It needs about ${gb(lead.missing)} more from other computers. Keep this tab open.`);
    }
    const at = part.to ? `layers ${part.from + 1} to ${part.to} of ${part.layers}` : "";
    if (part.loading !== undefined) return set("loading", `Loading ${at}: ${Math.round(part.loading * 100)}%`, part.loading);
    if (part.ready) return set("on", `Your computer runs ${at}. Keep this tab open: if it closes, answers pause.`);
    set("on", r.link && !r.link.closed ? "Connected. Working out which part this computer gets..." : "Connecting to the other computers...");
  }
  const gb = (n) => `${Math.max(0.1, n).toFixed(1)} GB`;

  async function start(name, { gb: spare, speed, smooth }) {
    const r = run = { offerGB: spare, part: {}, lead: null, link: null, leader: null, tab: crypto.randomUUID(), cancelled: new Set() }, live = () => run === r && on(); s.served = 0; set("loading", "Getting ready...");
    try { r.keys = await createHelper({ room: room.id, roomKey: keys()?.key }); s.safety = r.keys.safety; r.gpu = await openGpu(); } catch (err) { if (live()) { run = null; set("off", err.message); } throw err; }
    if (!live()) return r.gpu.device.destroy();
    r.gpu.device.lost.then((i) => { if (i.reason !== "destroyed" && live()) fail("The graphics card stopped responding. Reload this page to try again."); });
    r.rest = stayAwake({
      onTick: () => { r.net.send({ type: "heartbeat" }); r.lead?.tick(); },
      onSlept: () => { set("asleep", "Paused: this tab went to sleep. Reconnecting..."); r.net.reset(); },
      onFreeze: () => { r.net.send({ type: "sleeping" }); set("asleep", "Paused: this tab went to sleep. Reconnecting..."); },
    });
    const send = (m) => r.net.send(m), intro = introductions(room.id, keys()?.key);
    r.net = connectRoom({
      id: room.id, hello: () => ({ type: "hello", role: "worker", model: model.id, code: keys()?.access, key: r.keys.pub, name, tab: r.tab, offerGB: r.offerGB, leading: !!r.lead, linked: !!r.link && !r.link.closed }),
      onChange: () => { if (!live()) return; if (!r.net.ready) r.lead?.cancelAll(); else if (s.phase === "asleep") s.phase = "on"; show(); },
      onMessage(m) {
        if (!live()) return;
        if (m.type === "group") {
          if (m.lead === m.you) {
            dropLink(r); r.lead ??= new Lead({ device: r.gpu.device, offerGB: r.offerGB, speed, modelId: model.id, smooth, send, intro, slow, onState: show, onFail: fail }); r.lead.members(m.you, m.members ?? []);
          } else { if (r.lead) { r.lead.stop(); r.lead = null; } if (r.leader !== m.lead) dropLink(r); }
          r.leader = m.lead; show();
        } else if (m.type === "signal") { if (r.lead) r.lead.signal(m); else if (m.from === r.leader) meet(m); }
        else if (m.type === "job" && r.lead) answer(m, r.lead, r.net.ws);
        else if (m.type === "cancel") { r.cancelled.add(m.id); r.lead?.cancel(m.id); }
        else if (m.type === "forget") r.lead?.forget(m.chat);
        else if (m.type === "error" && FATAL.has(m.code)) fail(m.message);
      },
    });
    /** Opens a question, and seals the answer. */
    async function answer(m, lead, ws) {
      const send = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ id: m.id, ...o })); };
      let chat; try { chat = await r.keys.open(m, send); } catch { return send({ type: "error", unopened: true }); }
      if (r.lead !== lead || ws?.readyState !== 1 || r.cancelled.has(m.id)) return; // they left while it was being opened, so nothing of it may stay here
      await lead.answer({ id: m.id, chat: m.chat, messages: forModel(chat.messages, model.thinks), maxTokens: m.maxTokens }, (o) => (o.type === "delta" ? chat.say(o.text) : o.type === "done" ? chat.end(o) : send(o)));
    }
    /** The lead wants to connect. */
    async function meet({ n, code: theirs }) {
      dropLink(r); r.n = n;
      try {
        const j = await join(await intro.unwrap(theirs, `invite ${n}`)), code = await intro.wrap(j.reply, `reply ${n}`); if (!live() || r.n !== n) return; send({ type: "signal", n, code });
        const ch = await within(j.open, 30_000); if (!live() || r.lead || r.n !== n) return ch.close();
        const link = r.link = new Link(ch, slow);
        help(link, r.gpu.device, { offer: r.offerGB * GB, speed, onLess: (n) => { r.offerGB = n / GB; }, slow, smooth, onState(p) {
          if (r.link !== link) return; if (p.left) { r.link = null; r.part = {}; } else if (p.words) return; else r.part = p;
          if (live()) show();
        } });
      } catch { /* the lead tries again */ }
      if (live()) show();
    }
  }
  function dropLink(r) { const old = r.link; r.link = null; r.n = null; r.part = {}; old?.close(); }
  const fail = (text) => stop().then(() => set("off", text));
  async function stop() {
    const r = run; if (!r) return; run = null; set("off", "Stopped. This computer is no longer helping.");
    r.net?.stop(); r.lead?.stop(); dropLink(r); r.gpu?.device.destroy(); await r.rest?.();
  }
  addEventListener("pagehide", () => { run?.net?.stop(); run?.lead?.stop(); if (run) dropLink(run); });
  return { state: s, start, stop };
}
