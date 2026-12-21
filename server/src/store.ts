import fs from "node:fs";
import path from "node:path";
import type { LogFn } from "../../shared/log.js";
import { SlidingWindow } from "../../shared/limits.js";
import { PrivateRoom, ROOM_CREATE_PER_HOUR, newRoom, type RoomBackend, type RoomRecord } from "../../shared/rooms.js";

const MAX_ROOMS = 200;

/** Private clusters for the Node server. Records (names and key hashes, never the keys) are kept in one JSON file. */
export class RoomStore {
  private rooms = new Map<string, PrivateRoom>();
  private records = new Map<string, RoomRecord>();
  private quota = new SlidingWindow(ROOM_CREATE_PER_HOUR, 3600_000);
  private file: string;
  constructor(dir: string, private log?: LogFn) {
    this.file = path.join(dir, "rooms.json");
    if (!fs.existsSync(this.file)) return;
    // A damaged file must stop the server: starting empty would overwrite everyone's clusters.
    for (const r of JSON.parse(fs.readFileSync(this.file, "utf8")) as RoomRecord[]) this.open(r);
  }
  get size(): number { return this.rooms.size; }
  get(id: string): PrivateRoom | undefined { return this.rooms.get(id); }
  async expire(): Promise<void> { for (const r of [...this.rooms.values()]) await r.expireIfIdle(); this.quota.sweep(Date.now()); }

  backend(ip: string, inviteOrigins?: () => string[]): RoomBackend {
    const none = { ok: false, code: "no_room" } as const;
    return {
      create: async (name) => {
        if (this.rooms.size >= MAX_ROOMS) return { ok: false, code: "full" };
        if (this.quota.take(ip, Date.now())) return { ok: false, code: "rate_limited" };
        const { record, key, ownerKey } = await newRoom(name);
        this.open(record); this.write();
        return { ok: true, id: record.id, name: record.name, key, ownerKey };
      },
      info: async (id, key) => this.get(id)?.info(key) ?? none,
      rotate: async (id, ownerKey) => this.get(id)?.rotate(ownerKey) ?? none,
      remove: async (id, ownerKey) => this.get(id)?.remove(ownerKey) ?? none,
      inviteOrigins,
    };
  }
  private open(rec: RoomRecord): void {
    this.records.set(rec.id, rec);
    this.rooms.set(rec.id, new PrivateRoom(rec, (r) => {
      if (r) this.records.set(rec.id, r); else { this.records.delete(rec.id); this.rooms.delete(rec.id); }
      this.write();
    }, this.log));
  }
  private write(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file); // atomic: a crash never leaves half a file
  }
}
