// Shared by every page: which cluster we are in, navigation, and saved clusters.
import { suggestTier } from "/lib.js";
export const $ = (id) => document.getElementById(id);

// Invite links look like https://site/cluster#<id>.<key>. The part after # is never sent to the
// server by the browser, so the key stays out of access logs and Referer headers.
const INVITE = /^([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{22})$/;
export function parseInvite(text) {
  const s = String(text).trim(), m = INVITE.exec(s.includes("#") ? s.slice(s.indexOf("#") + 1) : s);
  return m ? { id: m[1], key: m[2], hash: `#${m[1]}.${m[2]}` } : null;
}
const raw = location.hash.slice(1);
export const room = raw ? parseInvite(raw) : null;
/** A link that names a cluster but is damaged. Pages must stop, never fall back to the public network. */
export const badLink = !!raw && !room;
addEventListener("hashchange", () => location.reload()); // another invite pasted into the same tab

export const cfg = await (await fetch("/api/config")).json();

// ---- which model option suits this device ----
export const deviceMemory = navigator.deviceMemory;
export const suggested = cfg.models.find((m) => m.tier === suggestTier(deviceMemory, navigator.userAgentData?.mobile || /Android|iPhone|iPad/.test(navigator.userAgent)));
export const tierName = (m) => m.tier[0].toUpperCase() + m.tier.slice(1);

export function openSocket() {
  return new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws${room ? `?room=${room.id}` : ""}`);
}
/** Errors that reconnecting cannot fix. */
export const FATAL = new Set(["bad_key", "no_room", "no_public", "bad_model"]);

export async function api(path, { method = "GET", secret, body } = {}) {
  const r = await fetch("/api/rooms" + path, { method, cache: "no-store", headers: { ...(secret && { authorization: `Bearer ${secret}` }), ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const o = await r.json().catch(() => ({ message: `The server answered ${r.status}.` }));
  if (!r.ok) throw Object.assign(new Error(o.message), { code: o.code });
  return o;
}

// ---- clusters remembered on this device ----
const KEY = "gpushare.clusters";
export function savedClusters() { try { const v = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(v) ? v : []; } catch { return []; } }
function store(list) { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage blocked: links still work */ } }
export function saveCluster(c) { const old = savedClusters(); store([{ ...old.find((x) => x.id === c.id), ...c }, ...old.filter((x) => x.id !== c.id)]); }
export function forgetCluster(id) { store(savedClusters().filter((x) => x.id !== id)); }

export function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; } // text only, never HTML

export async function copy(text, button) {
  const label = button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; } catch { button.textContent = "Press Ctrl+C"; }
  setTimeout(() => (button.textContent = label), 1500);
}

// ---- navigation ----
const h = room?.hash ?? "";
const links = room ? [["/cluster", "Cluster"], ["/chat", "Chat"], ["/donate", "Add this device"]]
  : cfg.publicNetwork ? [["/chat", "Chat"], ["/donate", "Donate GPU"], ["/status", "Status"], ["/host", "Self-host"]] : [["/check", "GPU check"]];
const nav = el("nav", {}, el("a", { className: "brand", href: "/", textContent: "GPU Share" }));
for (const [href, text] of links) { const a = el("a", { href: href + h, textContent: text }); if (location.pathname.replace(/\.html$/, "") === href) a.setAttribute("aria-current", "page"); nav.append(a); }
document.body.prepend(nav);

/** Shows a full-page message instead of the page. Returns true when the page must not continue. */
export function blocked() {
  const why = badLink ? "This invite link is incomplete. Copy the whole link again, including everything after the #."
    : !room && !cfg.publicNetwork ? "This server only runs private clusters. Create one, or open an invite link." : null;
  if (!why) return false;
  document.querySelector("main").replaceChildren(el("h1", { textContent: badLink ? "Link not recognised" : "Pick a cluster first" }), el("p", { textContent: why }), el("a", { className: "btn primary", href: "/", textContent: "Go to the start page" }));
  return true;
}
