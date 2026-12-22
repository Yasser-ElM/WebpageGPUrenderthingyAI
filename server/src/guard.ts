import { isIP } from "node:net";

const nameOf = (host: string): string => host.toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "").replace(/\.$/, "");

/**
 * Is this Host header a name this server really goes by? A hostile website can point its own domain at
 * 127.0.0.1 ("DNS rebinding") and so make a visitor's browser talk to their private server, but the
 * browser still sends the hostile name here. Addresses and home-network names can't be used that way.
 */
export function knownHost(host: string | undefined, own: readonly string[] = []): boolean {
  if (!host) return true; // browsers always send one
  const n = nameOf(host);
  return isIP(n) !== 0 || !n.includes(".") || /\.(localhost|local|lan|internal|trycloudflare\.com)$/.test(n) || own.some((o) => nameOf(o) === n);
}

/** Only this server's own pages may open a WebSocket. Programs that aren't browsers send no Origin. */
export function sameOrigin(origin: string | undefined, host: string | undefined, publicUrl?: string): boolean {
  if (!origin) return true;
  let o: URL; try { o = new URL(origin); } catch { return false; } // "null": a sandboxed or local page
  return o.host === host?.toLowerCase() || (!!publicUrl && o.origin === new URL(publicUrl).origin);
}

/** With a proxy in front, the last address in X-Forwarded-For is the one the proxy itself saw. Anything before it was sent by the visitor and can be made up. */
export function forwardedIp(header: string | string[] | undefined): string {
  return String(header ?? "").split(",").at(-1)!.trim();
}
