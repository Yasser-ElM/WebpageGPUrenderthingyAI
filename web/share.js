// Adds this computer's power to a room: loads the room's model and answers chats while the tab is open.
import * as engine from "/engine.js";
import { FATAL, connectRoom } from "/room.js";

const TICK = 5000, GAP = 12000; // no tick for this long means the browser or the computer was asleep

/** onState({phase, text, progress, served}): phase is off, loading, on, busy, asleep or away. */
export function createSharer({ room, model, code, onState }) {
  const s = { phase: "off", text: "", progress: null, served: 0 }, tab = crypto.randomUUID(), title = document.title;
  let net, clock, wake, name, last, busy = 0; const cancelled = new Set();
  const on = () => s.phase !== "off";
  const set = (phase, text, progress = null) => { Object.assign(s, { phase, text, progress }); document.title = phase === "asleep" ? "Paused: tab asleep" : title; onState(s); };
  const idle = () => set(busy ? "busy" : "on", busy ? "Answering a chat..." : "Your computer is helping. Waiting for a chat.");
  const asleep = () => set("asleep", "Paused: this tab went to sleep. Reconnecting...");

  async function start(deviceName) {
    name = deviceName; set("loading", "Getting ready...", 0);
    try { await engine.load(model, (_text, f) => { if (on()) set("loading", `Loading ${model.label}: ${Math.round(f * 100)}%`, f); }); }
    catch (err) { set("off", err?.message ?? String(err)); throw err; }
    if (!on()) return engine.unload(); // stopped while loading
    set("away", "Connecting..."); keepAwake(); last = Date.now();
    // Browsers slow down a hidden page's timers to one a minute, which looks like a lost device. A worker's timers keep time.
    clock = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${TICK})`], { type: "text/javascript" })));
    clock.onmessage = tick;
    if (room.laptops) await offer(true);
    net = connectRoom({ room, hello: () => ({ type: "hello", role: "worker", model: model.id, code: code(), name, tab }), onMessage, onChange: () => { if (!on() || !net) return; if (net.ready) idle(); else if (s.phase !== "asleep") set("away", "Lost the connection. Trying again..."); } });
  }
  /** In a room run by its laptops, a computer that helps may also be asked to be the Matchmaker. */
  const offer = async (yes) => { try { (await import("/laptops.js")).offer(room, yes); } catch { /* could not load: this computer still answers */ } };
  function tick() {
    const now = Date.now(), slept = now - last > GAP; last = now; if (!net) return;
    if (slept) { asleep(); net.reset(); return; } // the old connection is dead even if it looks open
    net.send({ type: "heartbeat" });
  }
  function onMessage(m) {
    if (m.type === "job") answer(m);
    else if (m.type === "cancel") { cancelled.add(m.id); engine.interrupt(m.id); }
    else if (m.type === "error") { if (m.code === "mode_changed" && m.laptops) offer(true); const text = m.message; if (FATAL.has(m.code)) stop().then(() => set("off", text)); }
  }
  async function answer(m) {
    busy++; idle();
    const ws = net.ws, send = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ id: m.id, ...o })); }, gone = () => cancelled.has(m.id) || ws?.readyState !== 1;
    try {
      const r = await engine.generate(model, m.messages, Math.min(m.maxTokens ?? 400, model.maxOutputTokens ?? 400), (text) => send({ type: "delta", text }), gone, m.id);
      if (!gone()) s.served++;
      send({ type: "done", ...r });
    } catch { send({ type: "error" }); }
    cancelled.delete(m.id); busy--; if (on() && s.phase !== "asleep" && s.phase !== "away") idle();
  }
  async function keepAwake() { try { wake = await navigator.wakeLock?.request("screen"); } catch { /* not allowed */ } }
  async function stop() {
    if (!on()) return;
    set("off", "Stopped. This computer is no longer helping.");
    clock?.terminate(); net?.stop(); net = clock = undefined; if (room.laptops) offer(false);
    await engine.unload(); try { await wake?.release(); } catch { /* already released */ }
  }
  document.addEventListener("visibilitychange", () => { if (on() && !document.hidden) keepAwake(); }); // released whenever the tab is hidden
  // Chrome and Edge say so just before they put a tab to sleep, so its chat can move to another computer straight away.
  document.addEventListener("freeze", () => { if (!net) return; net.send({ type: "sleeping" }); asleep(); });
  document.addEventListener("resume", () => { if (net) { last = Date.now(); net.reset(); } });
  addEventListener("pagehide", () => net?.stop());
  return { state: s, start, stop };
}
