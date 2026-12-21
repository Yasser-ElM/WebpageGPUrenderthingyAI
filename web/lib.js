// Pure helpers shared by the pages. No DOM and no network, so server/src/web.test.ts can test them.

/** Suggest an option from navigator.deviceMemory (GB, rounded; undefined in Firefox and Safari). */
export function suggestTier(memGB, isPhone = false) {
  if (isPhone || !memGB) return "small";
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
