import { test } from "node:test";
import assert from "node:assert/strict";
const { RoomChat } = await import(new URL("../../web/split-lead.js", import.meta.url).href);
/** One number per letter, so it is easy to see what the model would read. */
const tok = { message: (role: string, t: string) => [1, ...[...role[0] + t].map((c) => c.charCodeAt(0)), 2], answer: () => [1, 97], reader: () => () => "" };
const u = (content: string) => ({ role: "user", content }), a = (content: string) => ({ role: "assistant", content }), sys = { role: "system", content: "S" };
const flat = (...m: { role: string; content: string }[]) => [...m.flatMap((x) => tok.message(x.role, x.content)), ...tok.answer()];

test("the model reads exactly the conversation that person sent, and only the new part again", () => {
  const c = new RoomChat({ tok }); c.read([sys, u("hi")], 100); assert.deepEqual(c.ids, flat(sys, u("hi"))); assert.equal(c.done, 0);
  c.done = c.ids.length; const known = flat(sys, u("hi")).length; c.read([sys, u("hi"), a("yo"), u("more")], 100); assert.deepEqual(c.ids, flat(sys, u("hi"), a("yo"), u("more"))); assert.equal(c.done, known);
  c.done = c.ids.length; c.read([sys, u("new chat")], 100); assert.deepEqual(c.ids, flat(sys, u("new chat"))); assert.equal(c.done, tok.message("system", "S").length + 2, "the old conversation is gone");
  c.done = c.ids.length; c.read([sys, u("new chat")], 100); assert.equal(c.done, c.ids.length - 1, "one word is always read again");
});
test("a model change starts from nothing", () => { const g = { tok }, c = new RoomChat(g); c.read([u("hi")], 10); c.done = 5; g.tok = { ...tok }; c.read([u("hi")], 10); assert.equal(c.done, 0); });
test("old questions are dropped when the memory is full, and one that can't fit is refused", () => {
  const c = new RoomChat({ tok }), old = "x".repeat(900); c.read([sys, u(old), a(old), u("now")], 400); assert.deepEqual(c.ids, flat(sys, u("now")));
  assert.throws(() => c.read([sys, u("x".repeat(2100))], 400));
});
