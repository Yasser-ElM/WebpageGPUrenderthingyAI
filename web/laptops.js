// A room whose Matchmaker runs on one of its laptops. One PeerRoom per tab, shared by the chat and by
// this computer's helper. The rules are in shared/takeover.ts, built into web/matchmaker.js.
import { savedRooms } from "/app.js";
import { PeerRoom, memberId, roomHub } from "/matchmaker.js";
import { makeLink } from "/rtc.js";

const secret = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const me = await memberId(secret); // others see this; only the secret can claim it
let peers = null, wanted = false, roles = { me, matchmaker: null, backup: null }, tellRoles, tellBlocked;

// Browsers slow down a hidden page's timers. A worker's timers keep time.
function every(run, ms) {
  const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms})`], { type: "text/javascript" })), w = new Worker(url);
  w.onmessage = run; return () => { w.terminate(); URL.revokeObjectURL(url); };
}
function join(room) {
  if (peers) return peers;
  const mine = (peers = new PeerRoom({
    id: me, makeLink, every, makeHub: () => roomHub(room.model),
    connect: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?room=${room.id}`),
    hello: () => ({ type: "hello", role: "peer", secret, code: savedRooms().find((r) => r.id === room.id)?.code }),
    onroles: (r) => { roles = { me, ...r }; tellRoles?.(roles); },
    onblocked: () => tellBlocked?.(),
    onrefused: () => { if (peers === mine) peers = null; },
  }));
  if (wanted) peers.setCan(true);
  return peers;
}
export const openSocket = (room) => join(room).open();
/** Be ready to be Matchmaker, or not any more. */
export function offer(room, yes) { wanted = yes; if (yes) join(room).setCan(true); else peers?.setCan(false); }
export function watch(onRoles, onBlocked) { tellRoles = onRoles; tellBlocked = onBlocked; if (peers?.roles.turn) onRoles(roles); }

document.addEventListener("freeze", () => peers?.nap());
addEventListener("pagehide", () => { peers?.stop(); peers = null; });
