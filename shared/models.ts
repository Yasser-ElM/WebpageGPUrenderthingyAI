/**
 * The models people can run, on their own or in a room. Ids come from WebLLM's prebuilt list
 * (@mlc-ai/web-llm 0.2.89, src/config.ts); vramMB is WebLLM's own vram_required_MB estimate,
 * downloadGB is the size of the model's Hugging Face repo.
 */
export interface ModelInfo {
  id: string; label: string;
  /** The three everyday options, by how much memory a device has. */
  tier?: "small" | "medium" | "large";
  /** Too big for most laptops, so best run in a room where a few strong computers answer for everyone. */
  forRooms?: boolean;
  ramGB: number; vramMB: number; downloadGB: number;
  about: string;
  /** Too big for one ordinary computer: a room's computers each hold some of its layers. See shared/split.ts. */
  split?: boolean;
  /** Reasoning model: writes its thinking, then </think>, then the answer. */
  thinks?: boolean;
  /** Replace the defaults in limits.ts for a model whose answers are longer. */
  maxOutputTokens?: number; maxOutputChars?: number; jobTimeoutMs?: number;
}

export const MODELS: ModelInfo[] = [
  { id: "gemma3-1b-it-q4f16_1-MLC", label: "Gemma 3 1B", tier: "small", ramGB: 4, vramMB: 711, downloadGB: 0.7, about: "Quick and light. Fine for simple chat, weak on facts and reasoning." },
  { id: "Qwen3.5-2B-q4f16_1-MLC", label: "Qwen3.5 2B", tier: "medium", ramGB: 8, vramMB: 2245, downloadGB: 1.1, about: "Best all-rounder for an ordinary laptop." },
  // Thinking uses up most of its output, so it gets a bigger allowance. Prompt and output share a 4,096-token window.
  { id: "DeepSeek-R1-Distill-Qwen-7B-q4f16_1-MLC", label: "DeepSeek R1 7B", tier: "large", ramGB: 16, vramMB: 5107, downloadGB: 4.3, about: "Best at maths and logic. Thinks before it answers, so it is slower.",
    thinks: true, maxOutputTokens: 2_048, maxOutputChars: 12_000, jobTimeoutMs: 300_000 },
  { id: "Qwen3.5-4B-q4f16_1-MLC", label: "Qwen3.5 4B", forRooms: true, ramGB: 16, vramMB: 3868, downloadGB: 2.4, about: "A clear step up from 2B. Good when the room has a few decent laptops." },
  { id: "Qwen3.5-9B-q4f16_1-MLC", label: "Qwen3.5 9B", forRooms: true, ramGB: 16, vramMB: 6433, downloadGB: 5.1, about: "The strongest one here. One or two gaming PCs can run it for the whole room." },
  { id: "Qwen2.5-Coder-7B-Instruct-q4f16_1-MLC", label: "Qwen2.5 Coder 7B", forRooms: true, ramGB: 16, vramMB: 5107, downloadGB: 4.3, about: "Made for writing and fixing code. Good for a coding club or class." },
];
/**
 * Only for split rooms. The ids match web/split/models.js, which says where the files are. vramMB is a rough total
 * for the whole group; the group works out the exact number from the model file when it loads.
 */
export const SPLIT_MODELS: ModelInfo[] = [
  { id: "qwen3-8b", label: "Qwen3 8B", split: true, ramGB: 8, vramMB: 6_144, downloadGB: 5, about: "The easiest one to split. Two laptops with 4 GB of graphics memory each should be able to hold it." },
  { id: "qwen3-14b", label: "Qwen3 14B", split: true, ramGB: 8, vramMB: 11_264, downloadGB: 9, about: "Bigger than anything the full-copy rooms run. Should take about three computers with 4 GB each." },
  { id: "qwen3-32b", label: "Qwen3 32B", split: true, ramGB: 16, vramMB: 22_528, downloadGB: 19.8, about: "The biggest one. Takes several gaming PCs, and expect it to be very slow." },
];
export const ALL_MODELS: ModelInfo[] = [...MODELS, ...SPLIT_MODELS];
export const SYSTEM_PROMPT = "You are a helpful assistant. Keep answers concise and plain text.";
