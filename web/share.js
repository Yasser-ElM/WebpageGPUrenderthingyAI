// Adds this computer's power to a room: loads the room's model and answers chats while the tab is open.
import * as engine from "/engine.js";
import { forModel } from "/lib.js";
import { FATAL, connectRoom } from "/room.js";
import { stayAwake } from "/awake.js";
import { createHelper } from "/seal.js";

/** onState({phase, text, progress, served, safety}): phase is off, loading, on, busy, asleep or away. keys() is what codeKeys() made of the room code, if there is one. */
export function createSharer({ room, model, keys, onState }) {
  const s = { phase: "off", text: "", progress: null, served: 0 }, tab = crypto.randomUUID(), title = document.title;
  let net, rest, name, helper, busy = 0; const cancelled = new Set();
  const on = () => s.phase !== "off";
  const set = (phase, text, progress = null) => { Object.assign(s, { phase, text, progress }); document.title = phase === "asleep" ? "Paused: tab asleep" : title; onState(s); };
  const idle = () => set(busy ? "busy" : "on", busy ? "Answering a chat..." : "Your computer is helping. Waiting for a chat.");
  const asleep = () => set("asleep", "Paused: this tab went to sleep. Reconnecting...");

  async function start(deviceName) {
    name = deviceName; set("loading", "Getting ready...", 0);
    try { helper = await createHelper({ room: room.id, roomKey: keys()?.key }); s.safety = helper.safety; await engine.load(model, (_text, f) => { if (on()) set("loading", `Loading ${model.label}: ${Math.round(f * 100)}%`, f); }); }
    catch (err) { set("off", err?.message ?? String(err)); throw err; }
    if (!on()) return engine.unload(); // stopped while loading
    set("away", "Connecting...");
    rest = stayAwake({
      onTick: () => net?.send({ type: "heartbeat" }),
      onSlept: () => { if (net) { asleep(); net.reset(); } }, // the old connection is dead even if it looks open
      onFreeze: () => { if (net) { net.send({ type: "sleeping" }); asleep(); } },
    });
    net = connectRoom({ id: room.id, hello: () => ({ type: "hello", role: "worker", model: model.id, code: keys()?.access, key: helper.pub, name, tab }), onMessage, onChange: () => { if (!on()) return; if (net.ready) idle(); else if (s.phase !== "asleep") set("away", "Lost the connection. Trying again..."); } });
  }
  function onMessage(m) {
    if (m.type === "job") answer(m);
    else if (m.type === "cancel") { cancelled.add(m.id); engine.interrupt(m.id); }
    else if (m.type === "error") { const text = m.message; if (FATAL.has(m.code)) stop().then(() => set("off", text)); }
  }
  async function answer(m) {
    busy++; idle();
    const ws = net.ws, send = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ id: m.id, ...o })); }, gone = () => cancelled.has(m.id) || ws?.readyState !== 1;
    try {
      const chat = await helper.open(m, send).catch(() => null);
      if (!chat) send({ type: "error", unopened: true });
      else {
        const r = await engine.generate(model, forModel(chat.messages, model.thinks), Math.min(m.maxTokens ?? 400, model.maxOutputTokens ?? 400), chat.say, gone, m.id);
        if (!gone()) s.served++;
        await chat.end(r);
      }
    } catch { send({ type: "error" }); }
    cancelled.delete(m.id); busy--; if (on() && s.phase !== "asleep" && s.phase !== "away") idle();
  }
  async function stop() {
    if (!on()) return;
    set("off", "Stopped. This computer is no longer helping.");
    const rested = rest; net?.stop(); net = rest = helper = undefined; await rested?.();
    await engine.unload();
  }
  addEventListener("pagehide", () => net?.stop());
  return { state: s, start, stop };
}
