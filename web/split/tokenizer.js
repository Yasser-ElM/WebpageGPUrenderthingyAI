// Cuts text into the word pieces the model knows (byte-pair encoding), and turns its picks back into text.
const SPLIT = {
  qwen2: /(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu,
  smollm: /'(?:s|t|re|ve|m|ll|d)| ?\p{L}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu,
};
// GPT-2's trick: give every byte a printable character.
const CHAR = [], BYTE = new Map();
for (let b = 0, n = 0; b < 256; b++) { const c = String.fromCharCode((b > 32 && b < 127) || (b > 160 && b !== 173) ? b : 256 + n++); CHAR.push(c); BYTE.set(c, b); }

export class Tokenizer {
  constructor(meta) {
    this.words = meta["tokenizer.ggml.tokens"]; this.kinds = meta["tokenizer.ggml.token_type"] ?? [];
    this.split = SPLIT[meta["tokenizer.ggml.pre"]];
    if (meta["tokenizer.ggml.model"] !== "gpt2" || !this.split) throw new Error("This model cuts up words in a way the engine doesn't support yet");
    this.digits = this.split === SPLIT.smollm; // SmolLM cuts out every digit before anything else
    this.ids = new Map(this.words.map((w, i) => [w, i])); this.ranks = new Map(meta["tokenizer.ggml.merges"].map((m, i) => [m, i])); this.seen = new Map();
    this.start = this.ids.get("<|im_start|>"); this.end = this.ids.get("<|im_end|>");
    if (this.start === undefined || this.end === undefined) throw new Error("This model isn't made for chatting");
    this.stop = new Set([this.end, meta["tokenizer.ggml.eos_token_id"]]);
    this.think = /enable_thinking/.test(meta["tokenizer.chat_template"] ?? "");
  }

  bpe(piece) {
    const hit = this.seen.get(piece); if (hit) return hit;
    let p = [...piece];
    while (p.length > 1) {
      let best = Infinity, at = -1;
      for (let i = 0; i + 1 < p.length; i++) { const r = this.ranks.get(p[i] + " " + p[i + 1]); if (r < best) { best = r; at = i; } }
      if (at < 0) break;
      p.splice(at, 2, p[at] + p[at + 1]);
    }
    const ids = p.map((w) => this.ids.get(w)).filter((i) => i !== undefined);
    if (this.seen.size < 20000) this.seen.set(piece, ids);
    return ids;
  }

  /** Plain text only: special markers typed by a person are treated as ordinary text. */
  encode(text) {
    const out = [], enc = new TextEncoder();
    for (const part of this.digits ? text.split(/(\p{N})/u) : [text]) {
      if (!part) continue;
      for (const m of this.digits && /^\p{N}$/u.test(part) ? [part] : part.match(this.split) ?? []) out.push(...this.bpe(Array.from(enc.encode(m), (b) => CHAR[b]).join("")));
    }
    return out;
  }

  /** One chat message, with the markers the model was trained on. */
  message(role, text) { return [this.start, ...this.encode(`${role}\n${text}`), this.end, ...this.encode("\n")]; }
  /** Asks for an answer. Models that can think out loud first are told not to. */
  answer() {
    const ids = [this.start, ...this.encode("assistant\n")];
    if (this.think) { const nn = this.encode("\n\n"); ids.push(this.ids.get("<think>"), ...nn, this.ids.get("</think>"), ...nn); }
    return ids;
  }

  /** Returns a function that turns picks into text one at a time. Letters can be spread over several picks. */
  reader() {
    const td = new TextDecoder();
    return (id) => this.kinds[id] === 3 ? "" : td.decode(Uint8Array.from([...this.words[id] ?? ""].flatMap((c) => BYTE.has(c) ? [BYTE.get(c)] : [...new TextEncoder().encode(c)])), { stream: true });
  }
}
