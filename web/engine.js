import { followUp, remember } from "/lib.js";
// Runs a model in this tab with WebLLM. Used for chats on this computer and for sharing with a room.
// The file is fixed by version and by fingerprint: if the CDN ever sends anything else, the browser refuses it.
// To update, change both. Fingerprint: `npm pack` that version, then openssl dgst -sha384 -binary package/lib/index.js | base64
const WEBLLM = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/lib/index.js";
const FINGERPRINT = "sha384-Ref84b4rj3w459Bs/OGwaU2/d/XWiolN9Bp7MM/4sEPtBCVvkEGEHGmJ5NbiNj/A";
export const mock = new URLSearchParams(location.search).has("mock"); // ?mock=1: try the site without loading a model
let lib, engine, loaded, running, past, turn = Promise.resolve(); // past: the chat the model still has in memory

/** Fetched once, even if two parts of the page ask at the same moment. After a failure the next one tries again. */
export const library = () => (lib ??= fetchLibrary().catch((err) => { lib = undefined; throw err; }));
/** Someone is about to need a model: fetch the library (about 2 MB, kept by the browser) while they are still typing or reading. */
export const warmUp = () => { if (!mock && navigator.gpu) library().catch(() => {}); };
async function fetchLibrary() {
  let code; try { const r = await fetch(WEBLLM, { integrity: FINGERPRINT, credentials: "omit" }); if (r.ok) code = await r.blob(); } catch { /* offline, blocked, or not the file we expect */ }
  if (!code) throw new Error("Couldn't load the model library. Check your connection and try again.");
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" })); try { return await import(url); } finally { URL.revokeObjectURL(url); }
}
export const isLoaded = (model) => loaded === model.id;
export async function isDownloaded(model) { return mock ? false : (await library()).hasModelInCache(model.id); }

/** Throws a message meant for people if this browser cannot run models. */
export async function checkDevice() {
  if (mock) return;
  if (!navigator.gpu) throw new Error(!isSecureContext ? "Browsers only allow GPU access over https:// or on localhost. Open the https:// link instead." : "This browser can't run models. Try a recent Chrome or Edge, or Safari 26.");
  const a = await navigator.gpu.requestAdapter();
  if (!a) throw new Error("No usable graphics chip was found on this device.");
  if (!a.features.has("shader-f16")) throw new Error("This device's graphics chip is missing a feature the models need (16-bit maths).");
}
/** onProgress(text, fraction). Loading a second model replaces the first. */
export async function load(model, onProgress) {
  if (isLoaded(model)) return;
  await unload(); await checkDevice();
  if (mock) { for (const f of [0.3, 0.7, 1]) { onProgress("Loading", f); await new Promise((r) => setTimeout(r, 60)); } loaded = model.id; return; }
  const w = await library();
  try { engine = await w.CreateMLCEngine(model.id, { initProgressCallback: (p) => onProgress(p.text, p.progress) }); }
  catch (err) { throw new Error(`${err?.message ?? err}${model.tier === "small" ? "" : " This model may be too big for this device, so try a smaller one."}`); }
  loaded = model.id;
}
export async function unload() { const e = engine; engine = loaded = past = undefined; try { await e?.unload(); } catch { /* already gone */ } }
/** Stops the answer that was started with this tag, and no other. */
export function interrupt(tag) { if (running === tag) engine?.interruptGenerate(); }

/**
 * Streams one answer. Returns {truncated, tokensPerSec}. Answers take turns: two matchmakers may each send one.
 * keep: leave the chat in the model's memory, so a follow-up question doesn't make it read everything again. Only for this
 * person's own chat. Other people's chats are always cleared straight after the answer.
 */
export function generate(model, messages, maxTokens, onText, stopped, tag, keep = false) {
  const mine = turn.then(async () => {
    if (stopped()) return { truncated: false, tokensPerSec: 0 };
    running = tag; try { return await answer(model, messages, maxTokens, onText, stopped, keep); } finally { running = undefined; }
  });
  turn = mine.catch(() => {}); return mine;
}
async function answer(model, messages, maxTokens, onText, stopped, keep) {
  const t0 = performance.now(); let n = 0, truncated = false;
  if (mock) {
    for (const w of ((model.thinks ? "<think> mock thinking </think> " : "") + "This is a mock reply").split(" ")) { if (stopped()) break; await new Promise((r) => setTimeout(r, 100)); n++; onText(w + " "); }
  } else {
    const sent = followUp(messages, past); past = undefined; let all = "", whole = false;
    const stream = await engine.chat.completions.create({ messages: sent, stream: true, max_tokens: maxTokens, temperature: model.thinks ? 0.6 : 0.7, ...(!model.thinks && { extra_body: { enable_thinking: false } }) });
    for await (const c of stream) {
      if (stopped()) break;
      const why = c.choices[0]?.finish_reason; if (why === "length") truncated = true; if (why === "stop") whole = true;
      const text = c.choices[0]?.delta?.content ?? "";
      if (text) { n++; all += text; onText(text); }
    }
    if (keep && whole && !model.thinks) past = remember(messages, sent, all); else await engine.resetChat(); // thinking isn't kept, so those chats are read afresh
  }
  return { truncated, tokensPerSec: n / Math.max(0.001, (performance.now() - t0) / 1000) };
}
