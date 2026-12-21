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
const isMobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // iPads say they are Macs
export const suggested = cfg.models.find((m) => m.tier === suggestTier(deviceMemory));
export const tierName = (m) => m.tier[0].toUpperCase() + m.tier.slice(1);

export function openSocket() {
  return new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws${room ? `?room=${room.id}` : ""}`);
}
/** Errors that reconnecting cannot fix. */
export const FATAL = new Set(["bad_key", "no_room", "no_public", "bad_model", "paused"]);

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

// ---- preferences, kept in this browser ----
const PREFS = "gpushare.prefs";
export const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREFS)) ?? {}; } catch { return {}; } })();
export function setPref(key, value) { prefs[key] = value; try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* private window: lasts until the page closes */ } }

// ---- account (public network only) ----
export async function accountApi(path = "", { method = "GET", body } = {}) {
  const r = await fetch("/api/account" + path, { method, cache: "no-store", ...(method !== "GET" && { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }) });
  const o = await r.json().catch(() => ({ message: `The server answered ${r.status}.` }));
  if (!r.ok) throw Object.assign(new Error(o.message), { code: o.code });
  return o;
}
/** {account, free}, or null where there are no accounts (your own server). */
export const me = cfg.credits ? accountApi().catch(() => null) : Promise.resolve(null);

// ---- navigation ----
const ICONS = {
  Chat: "M4 5h16v11H10l-4 4v-4H4z", Share: "M12 15V4M8 8l4-4 4 4M5 13v6h14v-6", Devices: "M3 5h13v9H3zM7 18h5M18 9h3v10h-5v-3", Settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
};
const svg = (d) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), p = document.createElementNS(s.namespaceURI, "path"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); p.setAttribute("d", d); s.append(p); return s; };
const here = location.pathname.replace(/\.html$/, "").replace(/^\/index$/, "/");
const nav = el("nav", { className: "side" }, el("a", { className: "brand", href: "/" }, el("img", { src: "/icon.svg", alt: "" }), "GPU Share"));
for (const [href, text] of [["/", "Chat"], ["/share", "Share"], ["/devices", "Devices"], ["/settings", "Settings"]]) {
  const a = el("a", { href }, svg(ICONS[text]), text); if (here === href || (here === "/cluster" && href === "/devices")) a.setAttribute("aria-current", "page"); nav.append(a);
}
document.body.prepend(nav);
const pill = el("a", { className: "me", href: "/settings", hidden: true }); nav.append(pill);
export function showCredits({ name, balance, free }) {
  pill.hidden = false;
  pill.replaceChildren(el("b", { textContent: name ?? "Sign in" }), el("span", { textContent: name ? `${balance} credits, ${free} free today` : `${free} free credits today` }));
}
me.then((m) => m && showCredits({ ...m.account, free: m.account?.free ?? m.free }));

/**
 * The Turnstile check, where the site has one. Returns a function that gives a fresh token each time it is
 * called (tokens work once), or undefined straight away where there is no check.
 */
export function humanCheck(box) {
  if (!cfg.turnstileSiteKey) return async () => undefined;
  let give, next, id; const renew = () => { next = new Promise((r) => (give = r)); if (id !== undefined) turnstile.reset(id); };
  renew();
  window.onTurnstile = () => { id = turnstile.render(box, { sitekey: cfg.turnstileSiteKey, callback: (t) => give(t), "expired-callback": renew }); };
  document.head.append(el("script", { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstile&render=explicit", async: true }));
  return async () => { const t = await next; renew(); return t; };
}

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
  document.querySelector("main").replaceChildren(el("h1", { textContent: title }), el("p", { textContent: text }), el("a", { className: "btn primary", href: "/devices", textContent: "Go to Devices" }));
}
if (isMobile && here !== "/privacy") {
  nav.remove(); message("Open this on a computer", "GPU Share works on laptops and desktops. Phones and tablets aren't supported.");
  document.querySelector("main .btn").remove();
  await new Promise(() => {}); // never resolves, so the page's own script does not start
}
/** A damaged invite must stop the page, never fall back to the community. Returns true when it did. */
export function blocked() {
  if (badLink) message("Link not recognised", "This invite link is incomplete. Copy the whole link again, including everything after the #.");
  return badLink;
}
