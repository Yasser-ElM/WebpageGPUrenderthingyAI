// Direct connections between tabs (WebRTC). One connection per pair of tabs: a "beat" channel that
// says "I'm alive", plus one channel per chat or sharing session. See shared/takeover.ts.
const ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] }; // tells a tab its public address; carries no chats

function wrap(dc) {
  // The other side's first message can arrive just before our end counts as open, so keep early replies.
  const early = [], c = { send(d) { if (dc.readyState === "open") dc.send(d); else if (dc.readyState === "connecting") early.push(d); }, close() { dc.close(); } };
  dc.addEventListener("open", () => { for (const d of early.splice(0)) dc.send(d); });
  dc.onmessage = (e) => c.onmessage?.(e.data);
  dc.onclose = () => c.onclose?.();
  return c;
}

export function makeLink(initiator, on) {
  const pc = new RTCPeerConnection(ICE);
  let beat, ended = false, ready = false; const early = [];
  const end = () => { if (!ended) { ended = true; on.onclose(); pc.close(); } };
  const useBeat = (dc) => { beat = dc; dc.onopen = () => on.onopen(); dc.onmessage = (e) => on.onbeat(e.data); dc.onclose = end; if (dc.readyState === "open") on.onopen(); };
  let told = false; const held = []; // addresses go out only after the offer or answer they belong to
  const say = (first) => { if (ended) return; on.onnote(first); told = true; for (const n of held.splice(0)) on.onnote(n); };
  pc.onicecandidate = (e) => { if (!e.candidate) return; const n = { ice: e.candidate.toJSON() }; if (told) on.onnote(n); else held.push(n); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") end(); };
  pc.ondatachannel = ({ channel: dc }) => {
    if (dc.label === "beat") return useBeat(dc);
    const c = wrap(dc);
    if (dc.readyState === "open") on.onchannel(c); else dc.onopen = () => on.onchannel(c);
  };
  if (initiator) {
    useBeat(pc.createDataChannel("beat"));
    pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => say({ offer: pc.localDescription.sdp })).catch(end);
  }
  const settle = async () => { ready = true; for (const c of early.splice(0)) await pc.addIceCandidate(c).catch(() => {}); };
  return {
    async note(d) {
      try {
        if (d.offer) { await pc.setRemoteDescription({ type: "offer", sdp: d.offer }); await settle(); await pc.setLocalDescription(await pc.createAnswer()); say({ answer: pc.localDescription.sdp }); }
        else if (d.answer) { await pc.setRemoteDescription({ type: "answer", sdp: d.answer }); await settle(); }
        else if (d.ice) { if (ready) await pc.addIceCandidate(d.ice).catch(() => {}); else early.push(d.ice); }
      } catch { end(); }
    },
    channel: () => wrap(pc.createDataChannel("chat")),
    beat(d) { if (beat?.readyState === "open") beat.send(d); },
    close() { ended = true; pc.close(); },
  };
}
