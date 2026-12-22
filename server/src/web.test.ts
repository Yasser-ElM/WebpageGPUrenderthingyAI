import { test } from "node:test";
import assert from "node:assert/strict";
import { MODELS } from "../../shared/models.js";
import { LIMITS } from "../../shared/limits.js";

const { suggestTier, splitThinking, fitHistory, checkChat, forModel, MAX_PROMPT_CHARS } = await import(new URL("../../web/lib.js", import.meta.url).href);
const q = (content: string) => ({ role: "user", content }), a = (content: string) => ({ role: "assistant", content });

test("there is one everyday option per memory size, smallest first, and the rest are room models", () => {
  assert.deepEqual(MODELS.filter((m) => !m.forRooms).map((m) => [m.tier, m.ramGB, !!m.thinks]), [["small", 4, false], ["medium", 8, false], ["large", 16, true]]);
  assert.ok(MODELS.filter((m) => m.forRooms).every((m) => !m.tier && m.vramMB > 3500));
});
test("suggests an option from the reported memory", () => {
  for (const [gb, tier] of [[undefined, "small"], [2, "small"], [4, "small"], [8, "medium"], [16, "large"], [32, "large"]]) assert.equal(suggestTier(gb), tier, String(gb));
});
test("separates thinking from the answer", () => {
  assert.deepEqual(splitThinking("<think>\nhmm\n</think>\n\n42", true), { thinking: "hmm", answer: "42" });
  assert.deepEqual(splitThinking("hmm</think>42", true), { thinking: "hmm", answer: "42" });   // opening tag left out
  assert.deepEqual(splitThinking("hmm", true), { thinking: "hmm", answer: "" });               // still thinking
  assert.deepEqual(splitThinking("<think>hmm", true, true), { thinking: "hmm", answer: "" });
  assert.deepEqual(splitThinking("42", true, true), { thinking: "", answer: "42" });           // answered without thinking
  assert.deepEqual(splitThinking("<think>\n\n</think>\n\nhi", false), { thinking: "", answer: "hi" });
  assert.deepEqual(splitThinking("use </think> here", false), { thinking: "", answer: "use </think> here" });
});
test("history always fits the prompt limit and keeps the newest question", () => {
  const cases = [[q("a"), a("b"), q("c")], [q("a"), a("x".repeat(9000)), q("c")], [q("x".repeat(1500)), a("y".repeat(900)), q("z".repeat(700))], [q("z".repeat(2000))], [q("1"), a("2"), q("3"), a("4"), q("5"), a("6"), q("7")]];
  for (const h of cases) {
    const out = fitHistory(h, 2000);
    assert.ok(checkChat(out)); assert.equal(out.at(-1), h.at(-1)); assert.equal(out[0].role, "user");
  }
  assert.deepEqual(fitHistory(cases[0], 2000), cases[0]);
  assert.equal(fitHistory(cases[1], 2000)[1].content.length, 1998);
  assert.equal(fitHistory(cases[4], 2000).length, 5);
});
test("a helping computer only answers proper chats", () => {
  assert.equal(MAX_PROMPT_CHARS, LIMITS.maxPromptChars); assert.ok(checkChat([q("a"), a("b"), q("c")]));
  for (const bad of [null, [], "x", [null], [q("")], [q("  ")], [a("x")], [{ role: "system", content: "x" }], [{ role: "user", content: 5 }], [q("x".repeat(2001))], Array.from({ length: 13 }, () => q("x"))]) assert.ok(!checkChat(bad));
  assert.deepEqual(forModel([q("a")], false).map((m: any) => m.role), ["system", "user"]); assert.deepEqual(forModel([{ ...q("a"), extra: 1 }], true), [q("a")]);
});
