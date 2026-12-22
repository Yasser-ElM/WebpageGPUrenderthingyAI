import { SlidingWindow } from "./limits.js";

/**
 * A split room's group of computers. Together they hold one copy of a big model, each computer some of its layers.
 *
 * One computer is the lead. It holds the first layers, picks the words and answers every chat, so chats still go
 * through the Hub and its limits like in any other room. The lead and the helpers send each other numbers directly
 * (WebRTC, web/split/link.js). The matchmaker only carries the short codes they need to find each other.
 */
export interface SplitMember { offerGB: number; send(o: object): void }
export type SplitPhase = "empty" | "waiting" | "loading" | "ready";
export interface SplitView { phase: SplitPhase; offeredGB: number; missingGB: number | null; progress: number }
export interface SplitPlace { lead: boolean; state: "new" | "connecting" | "spare" | "layers" | "unreachable"; from?: number; to?: number; of?: number }

export const MAX_OFFER_GB = 1024;
export const LEAD_GRACE_MS = 10_000;  // a lead whose connection blips gets this long to come back, because a new lead means loading again
export const MAX_SPLIT_CHATS = 4;     // answered at once; web/split/group.js has the same limit
const CODES_PER_MIN = 200, CODE_RE = /^[A-Za-z0-9_-]{20,12000}$/;
const STATES = ["connecting", "spare", "layers", "unreachable"] as const;
const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : null);

export class SplitGroup<M extends SplitMember> {
  private members = new Map<string, M>(); // in order of arrival
  private leadId: string | null = null;
  private lost: { id: string | null; until: number } | null = null; // waiting for a lead to come back
  private report = { phase: "waiting" as SplitPhase, missingGB: null as number | null, progress: 0, chats: 0 };
  private started = false; // has this lead begun loading?
  private places = new Map<string, SplitPlace>();
  private codes = new SlidingWindow(CODES_PER_MIN, 60_000);
  constructor(private now: () => number, private changed: () => void) {}

  get lead(): M | undefined { return this.leadId === null ? undefined : this.members.get(this.leadId); }
  get ready(): boolean { return !!this.lead && this.report.phase === "ready"; }
  /** How many chats this computer may answer at once. Only a lead with a loaded model answers. */
  slots(m: M): number { return this.ready && this.lead === m ? this.report.chats : 0; }

  /** `linked` means this computer was already part of the group before its connection to the matchmaker dropped. */
  join(id: string, m: M, linked: boolean, wasLead: boolean): M | undefined {
    const old = this.members.get(id); this.members.set(id, m);
    if (this.leadId === id) { this.fresh(); this.tell(); return old; } // the lead reconnected before its old connection was noticed as gone
    if (!this.leadId && this.lost?.id === id) this.elect(id);
    else if (!this.leadId && !this.lost?.id && wasLead) this.elect(id); // the matchmaker restarted and forgot who led
    else if (!this.leadId) { if (linked) this.lost ??= { id: null, until: this.now() + LEAD_GRACE_MS }; this.settle(); }
    // Nothing is loaded yet, so a computer with more room can still take over for free.
    else if (this.report.phase === "waiting" && !this.started && m.offerGB > this.lead!.offerGB) this.elect(id);
    this.tell(); return old;
  }
  leave(id: string, m: M): void {
    if (this.members.get(id) !== m) return; // already replaced by a newer connection
    this.members.delete(id); this.places.delete(id);
    if (this.leadId === id) { this.leadId = null; this.fresh(); this.lost = { id, until: this.now() + LEAD_GRACE_MS }; }
    if (!this.members.size) this.lost = null;
    this.tell();
  }
  /** Picks a lead if it is time to. Called by the Hub's timer. */
  settle(): void {
    if (this.leadId || !this.members.size || (this.lost && this.now() < this.lost.until)) return;
    let best: string | null = null; for (const [id, m] of this.members) if (best === null || m.offerGB > this.members.get(best)!.offerGB) best = id;
    this.elect(best!); this.tell();
  }
  private fresh(): void { this.report = { phase: "waiting", missingGB: null, progress: 0, chats: 0 }; this.places.clear(); this.started = false; }
  private elect(id: string): void { this.leadId = id; this.lost = null; this.fresh(); }
  /** Everyone hears who leads. The lead also hears who is here, always as the whole list, so a lost message can't leave it out of date. */
  private tell(): void {
    for (const [id, m] of this.members) if (this.leadId) m.send({ type: "group", lead: this.leadId, you: id, ...(id === this.leadId && { members: [...this.members.keys()].filter((x) => x !== id) }) });
    this.changed();
  }

  /** Returns true if the message was about the group. Everything in it is untrusted. */
  message(id: string, m: any): boolean {
    if (m.type === "signal") {
      if (typeof m.code !== "string" || !CODE_RE.test(m.code) || !Number.isSafeInteger(m.n)) return true;
      // Codes only pass between the lead and a member. Helpers can't use this to reach each other.
      const to = id === this.leadId ? (m.to !== id && typeof m.to === "string" ? this.members.get(m.to) : undefined) : this.lead;
      if (to && !this.codes.take(id, this.now())) to.send({ type: "signal", from: id, n: m.n, code: m.code });
      return true;
    }
    if (m.type !== "group") return false;
    if (id !== this.leadId || !["waiting", "loading", "ready"].includes(m.phase)) return true;
    const chats = num(m.chats, MAX_SPLIT_CHATS) ?? 0;
    if (m.phase === "ready" && chats < 1) return true;
    this.report = { phase: m.phase, missingGB: m.phase === "waiting" ? num(m.missingGB, 10_000) : null, progress: num(m.progress, 1) ?? 0, chats: Math.floor(chats) };
    if (m.phase !== "waiting") this.started = true;
    this.places.clear(); const of = num(m.layers, 1000) ?? 0;
    for (const p of Array.isArray(m.places) ? m.places.slice(0, 200) : []) {
      if (!p || typeof p.id !== "string" || !this.members.has(p.id) || !STATES.includes(p.state)) continue;
      const from = num(p.from, of), to = num(p.to, of);
      this.places.set(p.id, { lead: p.id === this.leadId, state: p.state, ...(p.state === "layers" && from !== null && to !== null && { from: Math.floor(from), to: Math.floor(to), of: Math.floor(of) }) });
    }
    this.changed(); return true;
  }

  place(id: string): SplitPlace { return this.places.get(id) ?? { lead: id === this.leadId, state: "new" }; }
  view(): SplitView {
    let offeredGB = 0; for (const m of this.members.values()) offeredGB += m.offerGB;
    return { phase: this.members.size ? this.report.phase : "empty", offeredGB: Math.round(offeredGB * 10) / 10, missingGB: this.report.missingGB, progress: this.report.progress };
  }
  sweep(): void { this.codes.sweep(this.now()); this.settle(); }
}
