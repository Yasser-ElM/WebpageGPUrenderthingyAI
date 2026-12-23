// The "are you human?" check (Cloudflare Turnstile). Off unless the site has a key for it.
import { el } from "/app.js";

let lib;
const load = () => (lib ??= new Promise((ok, no) => {
  window.onTurnstile = () => ok(window.turnstile);
  const s = el("script", { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstile&render=explicit", async: true });
  s.onerror = () => { lib = undefined; s.remove(); no(new Error("The human check could not load. An ad blocker may be stopping it.")); };
  document.head.append(s);
}));

/** Fetches the check ahead of time. If that fails, humanToken tries again and says so. */
export const warmUp = () => { load().catch(() => {}); };

/** Runs the check inside `box` and gives back proof. Proof works once and goes stale after five minutes, so ask right before each use. */
export async function humanToken(box, sitekey) {
  if (!sitekey) return undefined;
  const turnstile = await load(), spot = el("div"); let id;
  box.append(spot); box.hidden = false;
  try { return await new Promise((ok) => { id = turnstile.render(spot, { sitekey, callback: ok }); }); }
  finally { turnstile.remove(id); spot.remove(); box.hidden = true; }
}
