// Runs a model in this tab with WebLLM. Used for chats on this computer and for sharing with a room.
const WEBLLM = "https://esm.run/@mlc-ai/web-llm@0.2.89"; // pinned version
export const mock = new URLSearchParams(location.search).has("mock"); // ?mock=1: try the site without loading a model
let lib, engine, loaded, running, turn = Promise.resolve();

export const library = async () => (lib ??= await import(WEBLLM));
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
export async function unload() { const e = engine; engine = loaded = undefined; try { await e?.unload(); } catch { /* already gone */ } }
/** Stops the answer that was started with this tag, and no other. */
export function interrupt(tag) { if (running === tag) engine?.interruptGenerate(); }

/** Streams one answer. Returns {truncated, tokensPerSec}. Answers take turns: two matchmakers may each send one. */
export function generate(model, messages, maxTokens, onText, stopped, tag) {
  const mine = turn.then(async () => {
    if (stopped()) return { truncated: false, tokensPerSec: 0 };
    running = tag; try { return await answer(model, messages, maxTokens, onText, stopped); } finally { running = undefined; }
  });
  turn = mine.catch(() => {}); return mine;
}
async function answer(model, messages, maxTokens, onText, stopped) {
  const t0 = performance.now(); let n = 0, truncated = false;
  if (mock) {
    for (const w of ((model.thinks ? "<think> mock thinking </think> " : "") + "This is a mock reply").split(" ")) { if (stopped()) break; await new Promise((r) => setTimeout(r, 100)); n++; onText(w + " "); }
  } else {
    const stream = await engine.chat.completions.create({ messages, stream: true, max_tokens: maxTokens, temperature: model.thinks ? 0.6 : 0.7, ...(!model.thinks && { extra_body: { enable_thinking: false } }) });
    for await (const c of stream) {
      if (stopped()) break;
      if (c.choices[0]?.finish_reason === "length") truncated = true;
      const text = c.choices[0]?.delta?.content ?? "";
      if (text) { n++; onText(text); }
    }
    await engine.resetChat();
  }
  return { truncated, tokensPerSec: n / Math.max(0.001, (performance.now() - t0) / 1000) };
}
