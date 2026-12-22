import { test } from "node:test";
import assert from "node:assert/strict";
import { Introducer, type IntroConn, type RolesState } from "./introducer.js";

class Fake implements IntroConn {
  got: any[] = []; closed = false;
  send(d: string) { this.got.push(JSON.parse(d)); }
  close() { this.closed = true; }
  get roles() { return [...this.got].reverse().find((m) => m.type === "roles"); }
  all(type: string) { return this.got.filter((m) => m.type === type); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function setup(state: RolesState = { turn: 0 }) {
  let t = 1000;
  const saved: RolesState[] = [];
  const intro = new Introducer({ state, now: () => t, probeMs: 20, save: (s) => saved.push(s) });
  const join = (id: string, can = false) => { t++; const c = new Fake(); intro.join(id, c); if (can) intro.receive(id, JSON.stringify({ type: "can", value: true })); return c; };
  const say = (id: string, o: object) => intro.receive(id, JSON.stringify(o));
  return { intro, join, say, saved, later: (ms: number) => { t += ms; } };
}

test("the longest sharing laptop is Matchmaker, the next is Backup, and a tab that only chats is neither", () => {
  const { join } = setup();
  const chat = join("chat"); join("a", true); join("b", true); join("c", true);
  assert.deepEqual(chat.roles, { type: "roles", turn: 1, matchmaker: "a", backup: "b" });
});

test("a goodbye hands over at once, with a higher turn and a new Backup", () => {
  const { join, say } = setup();
  join("a", true); join("b", true); const c = join("c", true);
  say("a", { type: "bye" });
  assert.deepEqual(c.roles, { type: "roles", turn: 2, matchmaker: "b", backup: "c" });
});

test("a silent Matchmaker is asked first, and keeps the job if it answers", async () => {
  const { join, say } = setup();
  const a = join("a", true); join("b", true); const c = join("c");
  say("c", { type: "silent", who: "a" });
  assert.equal(a.all("alive?").length, 1);
  say("a", { type: "alive" }); await wait(40);
  assert.equal(c.roles.turn, 1); assert.deepEqual(c.all("still_there"), [{ type: "still_there", who: "a" }]);
});

test("many reports at once cause exactly one take-over", async () => {
  const { join, say } = setup();
  const a = join("a", true); join("b", true); const c = join("c", true); join("d");
  for (const id of ["b", "c", "d"]) say(id, { type: "silent", who: "a" });
  await wait(40);
  assert.deepEqual(c.roles, { type: "roles", turn: 2, matchmaker: "b", backup: "c" });
  assert.equal(a.closed, true);
  say("d", { type: "silent", who: "a" }); // late report about the old one
  assert.equal(c.roles.turn, 2);
});

test("losing only the line to the Introducer does not cost the Matchmaker its job", () => {
  const { intro, join, say } = setup();
  const a = join("a", true); const b = join("b", true);
  intro.leave("a", a);
  assert.equal(b.roles.matchmaker, "a");
  say("b", { type: "silent", who: "a" }); // now the direct connection is gone too
  assert.equal(b.roles.matchmaker, "b"); assert.equal(b.roles.turn, 2);
});

test("a laptop that comes back goes to the end of the line", () => {
  const { join, say } = setup();
  join("a", true); join("b", true); join("c", true);
  say("a", { type: "bye" });
  const a = join("a", true);
  assert.deepEqual([a.roles.matchmaker, a.roles.backup], ["b", "c"]);
});

test("a long-missing Matchmaker does not block people who arrive later", () => {
  const { intro, join, later } = setup();
  const a = join("a", true); intro.leave("a", a); later(9_000);
  const b = join("b", true);
  assert.deepEqual([b.roles.matchmaker, b.roles.turn], ["b", 2]);
});

test("a late close from a replaced socket is ignored", () => {
  const { intro, join } = setup();
  const old = join("a", true); join("a");
  assert.equal(old.closed, true); intro.leave("a", old);
  assert.equal(intro.size, 1);
});

test("turn numbers keep rising after a restart, and members are restored without an election", () => {
  const { intro, say } = setup({ turn: 7, matchmaker: "a", backup: "b" });
  const b = new Fake(); intro.restore({ id: "a", can: true, since: 1 }, new Fake()); intro.restore({ id: "b", can: true, since: 2 }, b);
  assert.equal(b.got.length, 0);
  say("a", { type: "bye" });
  assert.equal(b.roles.turn, 8);
});

test("notes go only to the named member and carry the real sender", () => {
  const { join, say } = setup();
  join("a"); const b = join("b"), c = join("c");
  say("a", { type: "note", to: "b", from: "c", data: { offer: "x" } });
  assert.deepEqual(b.all("note"), [{ type: "note", from: "a", data: { offer: "x" } }]);
  assert.equal(c.all("note").length, 0);
});
