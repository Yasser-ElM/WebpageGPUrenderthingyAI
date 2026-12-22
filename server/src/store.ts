import fs from "node:fs";
import path from "node:path";
import { Directory } from "../../shared/directory.js";
import type { LogFn } from "../../shared/log.js";
import { SlidingWindow } from "../../shared/limits.js";
import { MAX_ROOMS, ROOM_CREATE_PER_HOUR, Room, card, newRoom, type RoomBackend, type RoomRecord } from "../../shared/rooms.js";

/** Rooms for the Node server. Records (names, models and hashes, never the codes) are kept in one JSON file. */
export class RoomStore {
  readonly directory = new Directory();
  private rooms = new Map<string, Room>();
  private records = new Map<string, RoomRecord>();
  private quota = new SlidingWindow(ROOM_CREATE_PER_HOUR, 3600_000);
  private file: string;
  constructor(dir: string, private log?: LogFn) {
    this.file = path.join(dir, "rooms.json");
    if (!fs.existsSync(this.file)) return;
    // A damaged file must stop the server: starting empty would overwrite everyone's rooms.
    // Records without a model are clusters from before rooms existed; their invite links no longer work.
    for (const r of JSON.parse(fs.readFileSync(this.file, "utf8")) as RoomRecord[]) if (r.model) this.open(r);
  }
  get size(): number { return this.rooms.size; }
  get(id: string): Room | undefined { return this.rooms.get(id); }
  async expire(): Promise<void> { for (const r of [...this.rooms.values()]) await r.expireIfIdle(); this.quota.sweep(Date.now()); }

  backend(ip: string, adminToken?: string): RoomBackend {
    const none = { ok: false, code: "no_room" } as const;
    return {
      list: async () => this.directory.list(),
      create: async (o) => {
        if (this.rooms.size >= MAX_ROOMS) return { ok: false, code: "full" };
        const made = await newRoom(o);
        if (!made) return { ok: false, code: "bad_model" };
        if (this.quota.take(ip, Date.now())) return { ok: false, code: "rate_limited" };
        this.open(made.record); this.write();
        return { ok: true, room: card(made.record), code: made.code, ownerKey: made.ownerKey };
      },
      info: async (id, code) => this.get(id)?.info(code, ip) ?? none,
      setLock: async (id, ownerKey, locked) => this.get(id)?.setLock(ownerKey, locked) ?? none,
      setLaptops: async (id, ownerKey, laptops) => this.get(id)?.setLaptops(ownerKey, laptops) ?? none,
      remove: async (id, ownerKey) => this.get(id)?.remove(ownerKey, !!adminToken && ownerKey === adminToken) ?? none,
    };
  }
  private open(rec: RoomRecord): void {
    this.records.set(rec.id, rec); this.directory.put(card(rec));
    this.rooms.set(rec.id, new Room(rec, {
      save: (r) => {
        if (r) { this.records.set(rec.id, r); this.directory.put(card(r)); } else { this.records.delete(rec.id); this.rooms.delete(rec.id); this.directory.delete(rec.id); }
        this.write();
      },
      report: (r) => this.directory.report(rec.id, r),
      log: this.log,
    }));
  }
  private write(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file); // atomic: a crash never leaves half a file
  }
}
