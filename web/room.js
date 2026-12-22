// A room's connection to its matchmaker, on the site or on one of the room's laptops. Reconnects by itself.
/** Errors that reconnecting cannot fix. */
export const FATAL = new Set(["no_room", "bad_model", "need_code", "wrong_code", "too_many_tries", "human_check", "too_many_clients", "too_many_workers", "full_room"]);

/**
 * hello() is sent on every (re)connect. onMessage(message) gets everything the matchmaker says,
 * onChange() runs when the connection opens for business or drops. A fatal error stops it for good.
 * `room` is shared by everything in the tab: room.laptops says where the matchmaker is.
 */
export function connectRoom({ room, hello, onMessage, onChange }) {
  let stopped = false, delay = 0, timer;
  const net = {
    ws: null, ready: false, heard: 0,
    send: (o) => { if (net.ws?.readyState === 1) net.ws.send(JSON.stringify(o)); },
    /** Give up on a connection that looks open but is not, and start a new one. */
    reset() { const ws = net.ws; if (!ws) return; try { ws.close(); } catch { /* gone */ } delay = 0; lost(ws); },
    stop() { stopped = true; clearTimeout(timer); net.ready = false; try { net.ws?.close(1000); } catch { /* not open */ } net.ws = null; },
  };
  async function open() {
    const laptops = room.laptops && (await import("/laptops.js")); if (stopped || net.ws) return;
    const ws = (net.ws = laptops ? laptops.openSocket(room) : new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?room=${room.id}`));
    ws.onopen = () => ws.send(JSON.stringify(hello()));
    ws.onmessage = (e) => {
      if (net.ws !== ws) return;
      const m = JSON.parse(e.data); net.heard = Date.now();
      if ((m.type === "stats" || m.type === "registered") && !net.ready) { net.ready = true; delay = 0; onChange(); }
      if (m.type === "error" && m.code === "mode_changed") room.laptops = m.laptops;
      if (m.type === "error" && FATAL.has(m.code)) net.stop();
      onMessage(m);
    };
    ws.onclose = () => lost(ws);
  }
  function lost(ws) {
    if (net.ws !== ws) return;
    net.ws = null; net.ready = false; if (stopped) return;
    // A laptop room's socket waits by itself until there is a matchmaker.
    delay = room.laptops ? 100 : Math.min((delay || 500) * 2, 15000); timer = setTimeout(open, delay * (0.7 + Math.random() * 0.6));
    onChange();
  }
  open();
  return net;
}
