// Pure helpers shared by the pages. No DOM and no network, so server/src/web.test.ts can test them.

/** Suggest an option from navigator.deviceMemory (GB, rounded; undefined in Firefox and Safari). */
export function suggestTier(memGB) {
  if (!memGB) return "small";
  return memGB >= 16 ? "large" : memGB >= 8 ? "medium" : "small";
}

const OPEN = "<think>", CLOSE = "</think>";
/**
 * Split a reply into its thinking and its answer. A reasoning model may leave out the opening tag, so
 * until the closing tag arrives everything counts as thinking. `ended` means the model stopped by itself:
 * an untagged reply was then simply an answer.
 */
export function splitThinking(text, thinks, ended = false) {
  const t = text.trimStart(), tagged = t.startsWith(OPEN), body = tagged ? t.slice(OPEN.length) : t;
  if (!thinks && !tagged) return { thinking: "", answer: text };
  const i = body.indexOf(CLOSE);
  if (i >= 0) return { thinking: body.slice(0, i).trim(), answer: body.slice(i + CLOSE.length).trimStart() };
  return ended && !tagged ? { thinking: "", answer: t } : { thinking: body.trim(), answer: "" };
}

/**
 * Pick the turns to send: always the newest question, then as many earlier question/answer pairs as fit.
 * The oldest pair that only partly fits keeps its question and the start of its answer.
 */
export function fitHistory(history, maxChars, maxPairs = 2) {
  const out = [history[history.length - 1]];
  let left = maxChars - out[0].content.length;
  for (let i = history.length - 3; i >= 0 && maxPairs-- > 0; i -= 2) {
    const [q, a] = [history[i], history[i + 1]], room = left - q.content.length;
    if (room < Math.min(200, a.content.length)) break;
    out.unshift(q, a.content.length > room ? { ...a, content: a.content.slice(0, room) } : a);
    if (a.content.length >= room) break;
    left = room - a.content.length;
  }
  return out;
}

export const SYSTEM_PROMPT = "You are a helpful assistant. Keep answers concise and plain text.";
export const MAX_TURNS = 12, MAX_PROMPT_CHARS = 2000; // the same numbers as shared/limits.ts
/** Is this a chat a helping computer should answer? It comes from a stranger, and only that computer can read it, so it has to check. */
export function checkChat(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_TURNS) return false;
  let chars = 0;
  for (const m of messages) { if ((m?.role !== "user" && m?.role !== "assistant") || typeof m.content !== "string" || !m.content.trim()) return false; chars += m.content.length; }
  return chars <= MAX_PROMPT_CHARS && messages.at(-1).role === "user";
}
/** What the model reads. DeepSeek's model card says not to use a system prompt with R1 models. */
export const forModel = (messages, thinks) => (thinks ? messages : [{ role: "system", content: SYSTEM_PROMPT }, ...messages]).map(({ role, content }) => ({ role, content }));

// The model library keeps a chat in memory, and carries on from there only if the chat so far is exactly what it wrote. The
// page shows and stores answers tidied up, so `past` pairs the two: what was shown, and what to send for it.
export const remember = (messages, sent, text) => ({ shown: JSON.stringify([...messages, { role: "assistant", content: splitThinking(text, false, true).answer }]), sent: [...sent, { role: "assistant", content: text }] });
export const followUp = (messages, past) => (past && JSON.stringify(messages.slice(0, -1)) === past.shown ? [...past.sent, messages.at(-1)] : messages);
