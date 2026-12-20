import { DurableObject } from "cloudflare:workers";
import { Hub } from "../../shared/hub.js";
import { LIMITS } from "../../shared/limits.js";
import { MODELS } from "../../shared/models.js";

interface Env {
  HUB: DurableObjectNamespace;
  ASSETS: Fetcher;
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/config") {
      return Response.json({ models: MODELS, turnstileSiteKey: env.TURNSTILE_SITEKEY || null, limits: { maxPromptChars: LIMITS.maxPromptChars } }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== url.host) return new Response("Forbidden origin", { status: 403 });
      return env.HUB.getByName("main").fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

/** One global coordinator instance. All WebSockets terminate here; state lives in memory only. */
export class HubDO extends DurableObject<Env> {
  private hub: Hub;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.hub = new Hub({
      verifyHuman: env.TURNSTILE_SECRET
        ? async (token, ip) => {
            if (!token) return false;
            const body = new FormData();
            body.set("secret", env.TURNSTILE_SECRET!); body.set("response", token); body.set("remoteip", ip);
            const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
            return ((await r.json()) as { success?: boolean }).success === true;
          }
        : undefined,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const session = this.hub.connect(
      { send: (d) => server.send(d), close: (c, r) => server.close(c, r) },
      ip,
    );
    server.addEventListener("message", (e) => session.message(typeof e.data === "string" ? e.data : ""));
    server.addEventListener("close", () => session.close());
    server.addEventListener("error", () => session.close());
    return new Response(null, { status: 101, webSocket: client });
  }
}
