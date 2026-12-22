// Shared by every page: which room we are in, navigation, and rooms remembered in this browser.
import { suggestTier } from "/lib.js";
export const $ = (id) => document.getElementById(id);

// A room's address is https://site/#<id>. The id is public; a locked room also asks for its code.
/** The room named in the address: an id, null for none, or "bad" when the address is damaged. */
export const roomId = (() => { const h = location.hash.slice(1); return !h ? null : /^[A-Za-z0-9_-]{12}$/.test(h) ? h : "bad"; })();
addEventListener("hashchange", () => location.reload());

export const cfg = await (await fetch("/api/config")).json();

/** Every model a room can run. The split ones only work in rooms, so they aren't in cfg.models. */
export const roomModels = [...cfg.models, ...cfg.splitModels ?? []];

// ---- which model option suits this device ----
export const deviceMemory = navigator.deviceMemory;
const isMobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // iPads say they are Macs
export const suggested = cfg.models.find((m) => m.tier === suggestTier(deviceMemory));
export const needs = (m) => m.split ? `Needs about ${Math.round(m.vramMB / 1024)} GB of graphics memory in total, added up across the computers. Each one loads only its part of the ${m.downloadGB} GB.` : `Needs about ${(m.vramMB / 1024).toFixed(1)} GB of graphics memory. Loads ${m.downloadGB} GB, first time only.`;

export async function api(path, { method = "GET", secret, body } = {}) {
  const r = await fetch("/api/rooms" + path, { method, cache: "no-store", headers: { ...(secret && { authorization: `Bearer ${secret}` }), ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const o = await r.json().catch(() => ({ message: `The server answered ${r.status}.` }));
  if (!r.ok) throw Object.assign(new Error(o.message), { code: o.code, room: o.room });
  return o;
}

// ---- rooms remembered on this device: {id, name, code?, ownerKey?} ----
const KEY = "gpushare.rooms";
export function savedRooms() { try { const v = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(v) ? v : []; } catch { return []; } }
function store(list) { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage blocked: rooms still work until the tab closes */ } }
export function saveRoom(r) { const old = savedRooms(); store([{ ...old.find((x) => x.id === r.id), ...r }, ...old.filter((x) => x.id !== r.id)].slice(0, 30)); }
export function forgetRoom(id) { store(savedRooms().filter((x) => x.id !== id)); }
try { localStorage.removeItem("gpushare.clusters"); } catch { /* private clusters came before rooms */ }

export function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; } // text only, never HTML

export async function copy(text, button) {
  const label = button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; } catch { button.textContent = "Press Ctrl+C"; }
  setTimeout(() => (button.textContent = label), 1500);
}

// ---- preferences, kept in this browser ----
const PREFS = "gpushare.prefs";
export const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS)) ?? {}; } catch { return {}; } })();
export function setPref(key, value) { prefs[key] = value; try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* private window: lasts until the page closes */ } }

// ---- navigation ----
const ICONS = {
  "How it works": "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.6M12 16.5v.1", Chat: "M4 5h16v11H10l-4 4v-4H4z", Rooms: "M3 5h13v9H3zM7 18h5M18 9h3v10h-5v-3", Settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
};
const svg = (d) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), p = document.createElementNS(s.namespaceURI, "path"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); p.setAttribute("d", d); s.append(p); return s; };
const here = location.pathname.replace(/\.html$/, "").replace(/^\/index$/, "/");
const nav = el("nav", { className: "side" }, el("a", { className: "brand", href: "/" }, el("img", { src: "/icon.svg", alt: "" }), "GPU Share"));
for (const [href, text] of [["/", "Chat"], ["/rooms", "Rooms"], ["/settings", "Settings"], ["/welcome", "How it works"]]) {
  const a = el("a", { href }, svg(ICONS[text]), text); if (here === href) a.setAttribute("aria-current", "page"); nav.append(a);
}
document.body.prepend(nav);

/** Two clicks instead of a confirm() box. */
export function twoStep(button, sure, run) {
  const text = button.textContent; let armed;
  button.onclick = async () => {
    if (!armed) { button.textContent = sure; armed = setTimeout(() => { armed = null; button.textContent = text; }, 4000); return; }
    clearTimeout(armed); armed = null; button.disabled = true;
    try { await run(); } catch (err) { button.textContent = err.message; button.disabled = false; }
  };
}

export function message(title, text) {
  document.querySelector("main").className = "";
  document.querySelector("main").replaceChildren(el("h1", { textContent: title }), el("p", { textContent: text }), el("a", { className: "btn primary", href: "/rooms", textContent: "See all rooms" }));
}
if (isMobile && here !== "/privacy") {
  nav.remove(); message("Open this on a computer", "GPU Share works on laptops and desktops. Phones and tablets aren't supported.");
  document.querySelector("main .btn").remove();
  await new Promise(() => {}); // never resolves, so the page's own script does not start
}
