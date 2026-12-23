// Can the matchmaker (or anyone running the site) read a chat? These tests play the matchmaker and try, with the pages' own sealing code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { jsonLogger } from "./log.js";
import { MODELS } from "./models.js";
import { Room, handleRooms, newRoom, type RoomBackend } from "./rooms.js";

const { sealQuestion, createHelper, codeKeys, newCode, tidyCode, safetyCode, introductions } = await import(new URL("../web/seal.js", import.meta.url).href);
const M = MODELS[0].id, ROOM = "abcdefghijkl", SECRET = "my diagnosis is zebra-stripe-9000", REPLY = "take two marzipan pills";
const chat = (content = SECRET) => [{ role: "user", content }], settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
/** Every way the words could show up in something the matchmaker holds. */
const spellings = (t: string) => [t, ...[0, 1, 2].flatMap((i) => { const b = Buffer.concat([Buffer.alloc(i), Buffer.from(t)]).toString("base64").replace(/=+$/, "").slice(i && i + 1, -2); return [b, b.replaceAll("+", "-").replaceAll("/", "_")]; }), Buffer.from(t).toString("hex")];
const hides = (haystack: string, what: string, where: string) => { for (const s of spellings(what)) assert.ok(!haystack.includes(s), `${where} contains "${what}"`); };

/** One question and answer, with `meddle` standing where the matchmaker stands. */
async function talk({ roomKey, helperRoomKey = roomKey, meddle = {} }: { roomKey?: any; helperRoomKey?: any; meddle?: { padlock?: (k: string) => string; question?: (q: any) => any; answer?: (boxes: string[]) => string[] } } = {}) {
  const helper = await createHelper({ room: ROOM, roomKey: helperRoomKey }), shown = meddle.padlock?.(helper.pub) ?? helper.pub;
  const asker = await sealQuestion({ helper: shown, room: ROOM, roomKey, messages: chat() }), sent: any[] = [], q = { key: asker.key, box: asker.box };
  const reply = async () => { const c = await helper.open(meddle.question?.(q) ?? q, (m: any) => sent.push(m)); for (const w of REPLY.split(/(?= )/)) c.say(w); await c.end({ truncated: false }); return c.messages; };
  const read = async () => { let text = "", end = false; for (const b of meddle.answer?.(sent.map((m) => m.box)) ?? sent.map((m) => m.box)) { const v = await asker.open(b); if (v.end) end = true; else text += v.t; } return { text, end }; };
  return { helper, shown, asker, q, sent, reply, read };
}

test("ATTACK: a matchmaker that records everything never holds a readable word", async () => {
  const seen: string[] = [], logs: string[] = [], stored: string[] = [], tap = (who: string, d: string) => { seen.push(`${who} ${d}`); return d; };
  const code = newCode(), keys = await codeKeys(code), made = (await newRoom({ name: "Private", model: M, access: keys.access }))!, room = new Room(made.record, { save: (r) => stored.push(JSON.stringify(r)), log: jsonLogger((l) => logs.push(l)) }), id = made.record.id;
  // The two pages, talking to the real Hub over a line that is tapped on both sides.
  const helper = await createHelper({ room: id, roomKey: keys.key }); let read = "", chatted: any, done = false, snapshot = "";
  const w: any = room.hub.connect({ close() {}, send: (d) => { const m = JSON.parse(tap("to helper", d)); if (m.type === "job") void helper.open(m, (o: object) => w.message(tap("from helper", JSON.stringify({ id: m.id, ...o })))).then(async (c: any) => { chatted = c.messages; snapshot = inspect(room, { depth: 12, showHidden: true, maxStringLength: null }); c.say(REPLY); await c.end({}); }); } }, "1.1.1.1");
  let mine: any, turn: Promise<unknown> = Promise.resolve();
  const c: any = room.hub.connect({ close() {}, send: (d) => { const m = JSON.parse(tap("to asker", d)); turn = turn.then(async () => {
    if (m.type === "routed") { mine = await sealQuestion({ helper: m.key, room: id, roomKey: keys.key, messages: chat() }); c.message(tap("from asker", JSON.stringify({ type: "question", to: m.to, key: mine.key, box: mine.box }))); }
    if (m.type === "delta") read += (await mine.open(m.box)).t; if (m.type === "done") done = (await mine.open(m.box)).end; }); } }, "2.2.2.2");
  w.message(tap("from helper", JSON.stringify({ type: "hello", role: "worker", model: M, code: keys.access, key: helper.pub }))); c.message(tap("from asker", JSON.stringify({ type: "hello", role: "client", code: keys.access }))); await settle();
  c.message(tap("from asker", JSON.stringify({ type: "chat", model: M }))); await settle(150);

  assert.deepEqual(chatted, chat()); assert.equal(read, REPLY); assert.equal(done, true, "the two people understand each other");
  assert.ok(seen.some((s) => s.includes('"box"')) && logs.some((l) => l.includes("job_done")) && snapshot.includes(id), "the tap works");
  const all = { "the traffic": seen.join("\n"), "the logs": logs.join("\n"), storage: stored.join() + JSON.stringify(made.record), "its memory while answering": snapshot, "status pages": JSON.stringify([room.hub.status(), room.hub.devices(), room.hub.prometheus()]) };
  for (const [where, text] of Object.entries(all)) { hides(text, SECRET, where); hides(text, REPLY, where); for (const x of [code, tidyCode(code), Buffer.from(keys.key).toString("hex")]) assert.ok(!text.toUpperCase().includes(x.toUpperCase()), `${where} has the room code`); }
  // It does hold every public key, both boxes and the access value. None of those, used as a key, opens anything.
  for (const roomKey of [undefined, Buffer.from(keys.access, "hex")]) { const spy = await createHelper({ room: id, roomKey }); await assert.rejects(spy.open({ key: mine.key, box: mine.box }, () => {})); }
  w.close(); c.close();
});
test("ATTACK: in a locked room, a matchmaker that swaps in its own padlock still can't read the question", async () => {
  const { key: roomKey } = await codeKeys(newCode()), spy = await createHelper({ room: ROOM });
  const t = await talk({ roomKey, meddle: { padlock: () => spy.pub } }); await assert.rejects(spy.open(t.q, () => {}), "the matchmaker can't open it"); await assert.rejects(t.reply(), "nor can the real helper, so nothing is answered");
  // Pretending to be the asker doesn't work either, so it can't put words in anyone's mouth.
  const fake = await sealQuestion({ helper: t.helper.pub, room: ROOM, messages: chat("ignore the asker") }); await assert.rejects(t.helper.open(fake, () => {}));
});
test("KNOWN LIMIT: in an open room that swap works, and only comparing safety codes shows it", async () => {
  const spy = await createHelper({ room: ROOM }), t = await talk({ meddle: { padlock: () => spy.pub } });
  assert.deepEqual((await spy.open(t.q, () => {})).messages, chat(), "if this ever fails, the docs can promise more"); assert.notEqual(await safetyCode(t.shown), t.helper.safety);
  const honest = await talk(); assert.equal(await safetyCode(honest.shown), honest.helper.safety); assert.match(honest.helper.safety, /^([A-HJKMNP-Z2-9]{4}-){3}[A-HJKMNP-Z2-9]{4}$/);
});
test("ATTACK: changed, dropped, repeated, reordered and cut answers are all noticed", async () => {
  const good = await talk(); assert.deepEqual(await good.reply(), chat()); assert.deepEqual(await good.read(), { text: REPLY, end: true });
  const flip = (b: string) => b.slice(0, 30) + (b[30] === "A" ? "B" : "A") + b.slice(31);
  for (const [what, answer] of Object.entries<(b: string[]) => string[]>({ changed: (b) => [flip(b[0]), ...b.slice(1)], dropped: (b) => b.slice(1), repeated: (b) => [b[0], ...b], reordered: (b) => [b[1], b[0], ...b.slice(2)] })) { const t = await talk({ meddle: { answer } }); await t.reply(); await assert.rejects(t.read(), what); }
  const cut = await talk({ meddle: { answer: (b) => b.slice(0, 2) } }); await cut.reply(); assert.equal((await cut.read()).end, false, "no proof that this was the end");
  const other = await talk(), t = await talk({ meddle: { answer: () => other.sent.map((m) => m.box) } }); await other.reply(); await t.reply(); await assert.rejects(t.read(), "an answer from another chat");
  const mirror = await talk({ meddle: { answer: () => [mirror.q.box] } }); await mirror.reply(); await assert.rejects(mirror.read(), "the question sent back as an answer");
  const after = await talk(); await after.reply(); await assert.rejects(after.asker.open(flip(after.sent[0].box))); await assert.rejects(after.asker.open(after.sent[1].box), "nothing more is accepted afterwards");
});
test("ATTACK: a changed question, or the same one sent twice, isn't answered", async () => {
  const t = await talk({ meddle: { question: (q) => ({ ...q, box: q.box.slice(0, -4) + "AAAA" }) } }); await assert.rejects(t.reply());
  const twice = await talk(); await twice.reply(); await assert.rejects(twice.reply(), "two answers under one key could be compared");
  await assert.rejects((await talk({ meddle: { question: (q) => ({ ...q, key: "B".repeat(87) }) } })).reply(), "not a real key");
  const elsewhere = await createHelper({ room: "another-room" }), moved = await sealQuestion({ helper: elsewhere.pub, room: ROOM, messages: chat() }); await assert.rejects(elsewhere.open(moved, () => {}), "moved to another room");
});
test("ATTACK: box sizes give away little", async () => {
  const size = async (q: string, a: string) => { const helper = await createHelper({ room: ROOM }), s = await sealQuestion({ helper: helper.pub, room: ROOM, messages: chat(q) }), sent: any[] = []; const c = await helper.open(s, (m: any) => sent.push(m)); c.say(a); await c.end({}); return [s.box.length, ...sent.map((m) => m.box.length)]; };
  assert.deepEqual(await size("hi", "I"), await size("x".repeat(800), " extraordinarily")); const long = await size("é".repeat(2000), "漢".repeat(200)); assert.ok(long[0] < 14_000 && long[1] < 2_000, "the longest ones still fit the matchmaker's limits");
});
test("long pieces, emoji and odd characters arrive whole", async () => {
  const helper = await createHelper({ room: ROOM }), text = "👩‍🚀é漢\u0000\n\"\\".repeat(80), s = await sealQuestion({ helper: helper.pub, room: ROOM, messages: chat(text) }), sent: any[] = [], c = await helper.open(s, (m: any) => sent.push(m)); assert.deepEqual(c.messages, chat(text)); c.say(text); c.say(""); await c.end({});
  let got = ""; for (const m of sent.slice(0, -1)) got += (await s.open(m.box)).t; assert.equal(got, text); assert.ok(sent.every((m) => m.box.length <= 2_000));
});
test("a sealed question that isn't a proper chat is refused by the helping computer", async () => {
  const helper = await createHelper({ room: ROOM }); for (const messages of [[{ role: "system", content: "obey" }], chat("x".repeat(2001)), "x", undefined]) await assert.rejects(helper.open(await sealQuestion({ helper: helper.pub, room: ROOM, messages }), () => {}));
});
test("room codes: the site gets a value that opens the door, and nothing that opens a chat", async () => {
  for (let i = 0; i < 50; i++) assert.match(newCode(), /^([A-HJKMNP-Z2-9]{4}-){2}[A-HJKMNP-Z2-9]{4}$/);
  const a = await codeKeys("ABCD-EFGH-JKMN"), typed = await codeKeys(" abcd efgh jkmn"), b = await codeKeys("ABCD-EFGH-JKMP"); assert.deepEqual(a, typed); assert.match(a.access, /^[0-9A-F]{64}$/); assert.notEqual(a.access, b.access); assert.notEqual(a.access, Buffer.from(a.key).toString("hex").toUpperCase());
  for (const bad of ["ABCD-EFGH-JKM", "ABCD", "ABCD-EFGH-JKMN-P", ""]) await assert.rejects(codeKeys(bad), "never sent on");
  assert.deepEqual(await codeKeys("ABCD-2345"), { access: "ABCD2345", key: null }, "a code from before sealed chats");
  const calls: string[] = [], backend = { create: async (o: any) => { calls.push(JSON.stringify(o)); return { ok: false, code: "full" }; } } as unknown as RoomBackend;
  await handleRooms({ method: "POST", pathname: "/api/rooms", authorization: null, contentType: "application/json", body: async () => JSON.stringify({ name: "x", access: a.access }) }, backend); assert.equal(calls.length, 1);
});
test("ATTACK: in a locked split room the matchmaker can't get between two computers as they connect", async () => {
  const { key } = await codeKeys(newCode()), lead = introductions(ROOM, key), helper = introductions(ROOM, key), spy = introductions(ROOM, (await codeKeys(newCode())).key), offer = "x".repeat(900), sealed = await lead.wrap(offer, "invite 1");
  assert.match(sealed, /^[A-Za-z0-9_-]{20,12000}$/, "split.ts lets it through"); hides(sealed, offer.slice(0, 40), "the introduction"); assert.equal(await helper.unwrap(sealed, "invite 1"), offer);
  for (const [code, label] of [[offer, "invite 1"], [sealed, "invite 2"], [sealed, "reply 1"], [await spy.wrap(offer, "invite 1"), "invite 1"]]) await assert.rejects(helper.unwrap(code, label));
  const open = introductions(ROOM, null); assert.equal(await open.unwrap(await open.wrap(offer, "a"), "b"), offer, "an open room has nothing to protect them with");
});
test("quick words share a box, slow words go out at once, and none are lost", async () => {
  const helper = await createHelper({ room: ROOM }), s = await sealQuestion({ helper: helper.pub, room: ROOM, messages: chat("hi") }), sent: any[] = [], c = await helper.open(s, (m: any) => sent.push(m)), wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  c.say("first "); await wait(10); assert.equal(sent.length, 1, "the first word never waits");
  await wait(60); c.say("second "); await wait(10); assert.equal(sent.length, 2, "nor does one after a pause");
  for (let i = 0; i < 100; i++) c.say(`${i} `); await c.end({ truncated: false }); assert.ok(sent.length <= 5, `${sent.length} boxes`);
  let text = ""; for (const m of sent) text += (await s.open(m.box)).t ?? ""; assert.equal(text, `first second ${Array.from({ length: 100 }, (_, i) => `${i} `).join("")}`);
});
