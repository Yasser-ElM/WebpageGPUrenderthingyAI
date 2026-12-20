/**
 * Models donors can serve. Ids come from WebLLM's prebuilt list (@mlc-ai/web-llm 0.2.89,
 * src/config.ts); vramMB is WebLLM's own vram_required_MB estimate.
 */
export interface ModelInfo { id: string; label: string; vramMB: number; tier: "small" | "medium" | "large" }

export const MODELS: ModelInfo[] = [
  { id: "gemma3-1b-it-q4f16_1-MLC", label: "Gemma 3 1B", vramMB: 711, tier: "small" },
  { id: "Llama-3.2-1B-Instruct-q4f16_1-MLC", label: "Llama 3.2 1B", vramMB: 879, tier: "small" },
  { id: "gemma-2-2b-it-q4f16_1-MLC-1k", label: "Gemma 2 2B (1k context)", vramMB: 1583, tier: "medium" },
  { id: "gemma-4-E2B-it-q4f16_1-MLC", label: "Gemma 4 E2B", vramMB: 3387, tier: "large" },
];
export const MODEL_IDS: ReadonlySet<string> = new Set(MODELS.map((m) => m.id));
export const DEFAULT_MODEL = MODELS[0].id;
export const SYSTEM_PROMPT = "You are a helpful assistant. Keep answers concise and plain text.";
