export const LIMITS = {
  maxFrameChars: 16_384,        // any WebSocket message bigger than this closes the connection
  maxMessages: 12,              // chat turns per request
  maxPromptChars: 2_000,        // total characters across all turns
  maxOutputTokens: 400,         // passed to the donor's model; models.ts can raise this, maxOutputChars and jobTimeoutMs per model
  maxOutputChars: 4_000,        // hard cap enforced by the coordinator
  maxDeltaChars: 2_000,
  perIpPerMin: 12,              // chat requests per IP per minute
  perConnPerMin: 8,             // chat requests per connection per minute
  maxInflightPerIp: 2,
  maxWorkersPerIp: 4,
  maxClientsPerIp: 6,
  queueMax: 50,
  queueTimeoutMs: 45_000,
  jobTimeoutMs: 120_000,
  firstTokenTimeoutMs: 30_000,  // no first token by now = worker is stuck; retry elsewhere
  maxRetries: 1,                // failover attempts per request before a worker fault is shown to the user
} as const;
export type Limits = { [K in keyof typeof LIMITS]: number };

/** A private cluster is invite-only, and its members usually share one IP (home, classroom, tunnel). */
export const PRIVATE_LIMITS: Partial<Limits> = { perIpPerMin: 120, perConnPerMin: 20, maxInflightPerIp: 32, maxWorkersPerIp: 40, maxClientsPerIp: 40 };

/** Names typed by people: strip control and bidi characters, collapse spaces, cap the length. */
export function cleanName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const s = [...v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 40).join("").trim();
  return s || fallback;
}

/** What per-network limits count. One IPv6 customer has at least a /64, so its addresses count as one. */
export function networkOf(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("%")[0].split("::"), h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const all = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export class SlidingWindow {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {}
  /** Returns 0 and records the hit if allowed, otherwise ms until a slot frees. */
  take(key: string, now: number): number {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.max) { this.hits.set(key, arr); return this.windowMs - (now - arr[0]); }
    arr.push(now);
    this.hits.set(key, arr);
    return 0;
  }
  sweep(now: number): void {
    for (const [k, a] of this.hits) {
      const f = a.filter((t) => now - t < this.windowMs);
      if (f.length) this.hits.set(k, f); else this.hits.delete(k);
    }
  }
}

export interface ChatTurn { role: "user" | "assistant"; content: string }

/** Validates and normalizes untrusted client input. System messages are not allowed. */
export function validateChat(m: unknown): { ok: true; messages: ChatTurn[] } | { ok: false; message: string } {
  const msgs = (m as { messages?: unknown })?.messages;
  if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > LIMITS.maxMessages) return { ok: false, message: "invalid messages" };
  const out: ChatTurn[] = [];
  let chars = 0;
  for (const t of msgs) {
    const role = (t as ChatTurn)?.role, content = (t as ChatTurn)?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !content.trim()) return { ok: false, message: "invalid message" };
    chars += content.length;
    out.push({ role, content });
  }
  if (chars > LIMITS.maxPromptChars) return { ok: false, message: `prompt too long (max ${LIMITS.maxPromptChars} characters)` };
  if (out[out.length - 1].role !== "user") return { ok: false, message: "last message must be from user" };
  return { ok: true, messages: out };
}
