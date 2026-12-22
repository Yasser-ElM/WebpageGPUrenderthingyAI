/**
 * The Introducer: the small always-on part of a room whose Matchmaker runs on one of its laptops.
 * It knows who is in the room, passes connection notes between tabs so they can connect directly
 * (WebRTC), and decides which laptop is Matchmaker. It never sees a chat.
 *
 * Every new Matchmaker gets a higher turn number, and only this class hands them out, so two laptops
 * can never hold the same turn. Runtime independent: no Node or Cloudflare imports, and everything
 * it must remember across a restart is in `RolesState` plus each member's `Member` record.
 */
export interface RolesState { turn: number; matchmaker?: string; backup?: string; /** When the Matchmaker's connection to us dropped, if it has. */ absentSince?: number }
export interface Member { id: string; /** Shares its GPU, so it may be Matchmaker. */ can: boolean; /** Since when; the longest serving goes first. */ since: number }
export interface IntroConn { send(data: string): void; close(code?: number, reason?: string): void }
export interface IntroducerOptions {
  state?: RolesState;
  save?: (s: RolesState) => unknown;
  /** Called when a member's record changes, so a runtime that sleeps can store it with the socket. */
  saveMember?: (conn: IntroConn, m: Member) => unknown;
  now?: () => number;
  /** How long a laptop reported silent has to answer before it counts as off. */
  probeMs?: number;
  /** A Matchmaker missing this long is replaced as soon as anyone joins. */
  absentMs?: number;
}

export const PEER_ID_RE = /^[a-f0-9]{16}$/;
const MAX_MEMBERS = 64, MAX_NOTE_CHARS = 16_000;

export class Introducer {
  readonly state: RolesState;
  private members = new Map<string, { m: Member; conn: IntroConn }>();
  private probes = new Map<string, { timer: ReturnType<typeof setTimeout>; askers: Set<string> }>();
  constructor(private opts: IntroducerOptions = {}) { 
    // Without a saved state, count from the clock: a restarted server must not hand out an old turn again.
    this.state = { ...(opts.state ?? { turn: Math.floor(this.now() / 1000) }) };
  }
  private now(): number { return (this.opts.now ?? Date.now)(); }
  get size(): number { return this.members.size; }
  get sharing(): number { return [...this.members.values()].filter((x) => x.m.can).length; }
  /** Tell everyone why, then disconnect them. A room that starts again elects afresh, with a higher turn. */
  closeAll(o: { code: string; message: string } & Record<string, unknown>): void {
    for (const p of this.probes.values()) clearTimeout(p.timer);
    this.probes.clear();
    const all = [...this.members]; this.members.clear();
    this.state.matchmaker = this.state.backup = this.state.absentSince = undefined; this.opts.save?.({ ...this.state });
    for (const [, { conn }] of all) try { conn.send(JSON.stringify({ type: "error", ...o })); conn.close(1008, o.code); } catch { /* socket gone */ }
  }

  /** Put back a member whose socket outlived a restart of this object. Announces nothing. */
  restore(m: Member, conn: IntroConn): void { this.members.set(m.id, { m, conn }); }

  /** Returns false if the room is full. A tab that reconnects uses the same id and replaces its old socket. */
  join(id: string, conn: IntroConn): boolean {
    const old = this.members.get(id);
    if (!old && this.members.size >= MAX_MEMBERS) return false;
    const m: Member = { id, can: old?.m.can ?? false, since: old?.m.since ?? this.now() };
    this.members.set(id, { m, conn });
    this.opts.saveMember?.(conn, m);
    if (old && old.conn !== conn) { try { old.conn.close(1000, "replaced"); } catch { /* already closed */ } }
    const s = this.state;
    if (id === s.matchmaker) s.absentSince = undefined;
    else if (s.matchmaker && s.absentSince !== undefined && this.now() - s.absentSince > (this.opts.absentMs ?? 8_000)) s.matchmaker = undefined;
    if (!this.elect()) this.send(id, this.roles());
    return true;
  }

  /** The socket closed. `conn` guards against a late close from a socket that was already replaced. */
  leave(id: string, conn: IntroConn): void {
    if (this.members.get(id)?.conn !== conn) return;
    this.members.delete(id);
    // A Matchmaker that only lost its line to us may still be serving the room directly, so it keeps
    // the job until someone reports it silent.
    if (id === this.state.matchmaker) { this.state.absentSince = this.now(); this.opts.save?.({ ...this.state }); }
    this.elect();
  }

  receive(id: string, raw: string): void {
    const me = this.members.get(id);
    if (!me) return;
    if (raw.length > MAX_NOTE_CHARS) return me.conn.close(1009, "message too big");
    let x: any;
    try { x = JSON.parse(raw); } catch { return me.conn.close(1003, "bad json"); }
    if (x?.type === "note") { if (typeof x.to === "string" && x.to !== id) this.send(x.to, { type: "note", from: id, data: x.data }); }
    else if (x?.type === "can") {
      if (me.m.can === !!x.value) return;
      me.m = { ...me.m, can: !!x.value, since: this.now() };
      this.opts.saveMember?.(me.conn, me.m);
      if (!me.m.can && id === this.state.matchmaker) this.state.matchmaker = undefined;
      this.elect();
    }
    else if (x?.type === "bye") this.remove(id, "bye");
    else if (x?.type === "silent") this.reported(id, x.who);
    else if (x?.type === "alive") this.answered(id);
  }

  private reported(by: string, who: unknown): void {
    if (typeof who !== "string" || who === by || (who !== this.state.matchmaker && who !== this.state.backup)) return;
    if (!this.members.has(who)) { if (who === this.state.matchmaker) this.state.matchmaker = undefined; this.elect(); return; }
    const p = this.probes.get(who);
    if (p) { p.askers.add(by); return; }
    this.probes.set(who, { askers: new Set([by]), timer: setTimeout(() => { this.probes.delete(who); this.remove(who, "silent"); }, this.opts.probeMs ?? 2_000) });
    this.send(who, { type: "alive?" });
  }
  private answered(id: string): void {
    const p = this.probes.get(id);
    if (!p) return;
    clearTimeout(p.timer); this.probes.delete(id);
    for (const a of p.askers) this.send(a, { type: "still_there", who: id });
  }
  private remove(id: string, why: string): void {
    const x = this.members.get(id);
    this.members.delete(id);
    const p = this.probes.get(id);
    if (p) { clearTimeout(p.timer); this.probes.delete(id); }
    if (id === this.state.matchmaker) this.state.matchmaker = undefined;
    this.elect();
    try { x?.conn.close(1000, why); } catch { /* already closed */ }
  }

  /** Fill empty roles, longest serving first. Tells everyone and returns true if anything changed. */
  private elect(): boolean {
    const s = this.state, before = JSON.stringify([s.turn, s.matchmaker, s.backup]);
    const able = [...this.members.values()].map((x) => x.m).filter((m) => m.can).sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));
    const isAble = (id?: string) => able.some((m) => m.id === id);
    if (!s.matchmaker) {
      const next = isAble(s.backup) ? s.backup : able[0]?.id;
      s.absentSince = undefined;
      if (next) { s.matchmaker = next; s.turn++; }
    }
    if (!isAble(s.backup) || s.backup === s.matchmaker) s.backup = able.find((m) => m.id !== s.matchmaker)?.id;
    if (JSON.stringify([s.turn, s.matchmaker, s.backup]) === before) return false;
    this.opts.save?.({ ...s });
    for (const id of this.members.keys()) this.send(id, this.roles());
    return true;
  }
  private roles() { const { turn, matchmaker, backup } = this.state; return { type: "roles", turn, matchmaker: matchmaker ?? null, backup: backup ?? null }; }
  private send(id: string, o: object): void { try { this.members.get(id)?.conn.send(JSON.stringify(o)); } catch { /* socket gone */ } }
}
