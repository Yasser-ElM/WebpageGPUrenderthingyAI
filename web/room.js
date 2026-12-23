// A room's connection to its matchmaker. Reconnects by itself.
/** Errors that reconnecting cannot fix. */
export const FATAL = new Set(["no_room", "bad_model", "need_code", "wrong_code", "too_many_tries", "human_check", "too_many_clients", "too_many_workers"]);

/** Opens the line to a room without saying anything yet. It takes a few trips back and forth, so it can start while the page does something else. */
export const callRoom = (id) => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?room=${id}`);

/**
 * before() may finish some work ahead of every (re)connect, then hello() is sent. onMessage(message) gets everything the matchmaker says,
 * onChange() runs when the connection opens for business or drops. A fatal error stops it for good.
 * `line` is what callRoom() gave, if the page called ahead.
 */
export function connectRoom({ id, line, before, hello, onMessage, onChange }) {
  let stopped = false, delay = 0, timer;
  const net = {
    ws: null, ready: false, heard: 0,
    send: (o) => { if (net.ws?.readyState === 1) net.ws.send(JSON.stringify(o)); },
    /** Give up on a connection that looks open but is not, and start a new one. */
    reset() { const ws = net.ws; if (!ws) return; try { ws.close(); } catch { /* gone */ } delay = 0; lost(ws); },
    stop() { stopped = true; clearTimeout(timer); net.ready = false; try { net.ws?.close(1000); } catch { /* not open */ } net.ws = null; },
  };
  async function open() {
    if (before) { try { await before(); } catch { return retry(); } if (stopped) return; }
    const ws = (net.ws = line?.readyState < 2 ? line : callRoom(id)), greet = () => ws.send(JSON.stringify(hello())); line = undefined; // 2 and up: closed meanwhile
    if (ws.readyState === 1) greet(); else ws.onopen = greet;
    ws.onmessage = (e) => {
      if (net.ws !== ws) return;
      const m = JSON.parse(e.data); net.heard = Date.now();
      if ((m.type === "stats" || m.type === "registered") && !net.ready) { net.ready = true; delay = 0; onChange(); }
      if (m.type === "error" && FATAL.has(m.code)) net.stop();
      onMessage(m);
    };
    ws.onclose = () => lost(ws);
  }
  function lost(ws) {
    if (net.ws !== ws) return;
    net.ws = null; net.ready = false; if (stopped) return;
    retry(); onChange();
  }
  function retry() { if (stopped) return; delay = Math.min((delay || 500) * 2, 15000); timer = setTimeout(open, delay * (0.7 + Math.random() * 0.6)); }
  open();
  return net;
}
