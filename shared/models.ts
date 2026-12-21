/**
 * The three options people choose from, by how much memory their device has. Ids come from WebLLM's
 * prebuilt list (@mlc-ai/web-llm 0.2.89, src/config.ts); vramMB is WebLLM's own vram_required_MB
 * estimate, downloadGB is the size of the model's Hugging Face repo.
 */
export interface ModelInfo {
  id: string; label: string; tier: "small" | "medium" | "large";
  ramGB: number; vramMB: number; downloadGB: number;
  about: string;
  /** What one answer costs on the public network, and what the device that gives it earns. */
  credits: number;
  /** Reasoning model: writes its thinking, then </think>, then the answer. */
  thinks?: boolean;
  /** Replace the defaults in limits.ts for a model whose answers are longer. */
  maxOutputTokens?: number; maxOutputChars?: number; jobTimeoutMs?: number;
}

export const MODELS: ModelInfo[] = [
  { id: "gemma3-1b-it-q4f16_1-MLC", label: "Gemma 3 1B", tier: "small", ramGB: 4, credits: 1, vramMB: 711, downloadGB: 0.7, about: "Quick and light. Fine for simple chat, weak on facts and reasoning." },
  { id: "Qwen3.5-2B-q4f16_1-MLC", label: "Qwen3.5 2B", tier: "medium", ramGB: 8, credits: 2, vramMB: 2245, downloadGB: 1.1, about: "Best all-rounder for an ordinary laptop." },
  // Thinking uses up most of its output, so it gets a bigger allowance. Prompt and output share a 4,096-token window.
  { id: "DeepSeek-R1-Distill-Qwen-7B-q4f16_1-MLC", label: "DeepSeek R1 7B", tier: "large", ramGB: 16, credits: 5, vramMB: 5107, downloadGB: 4.3, about: "Best at maths and logic. Thinks before it answers, so it is slower.",
    thinks: true, maxOutputTokens: 2_048, maxOutputChars: 12_000, jobTimeoutMs: 300_000 },
];
export const MODEL_IDS: ReadonlySet<string> = new Set(MODELS.map((m) => m.id));
export const SYSTEM_PROMPT = "You are a helpful assistant. Keep answers concise and plain text.";
