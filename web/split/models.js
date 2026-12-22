// The models a room can split. Helpers only ever load models from this list, whatever the Host asks for.
// GB is the file size on Hugging Face.
const hf = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;
export const SPLIT_MODELS = [
  { id: "smollm2-135m", label: "SmolLM2 135M (tiny, for testing)", gb: 0.1, url: hf("QuantFactory/SmolLM2-135M-Instruct-GGUF", "SmolLM2-135M-Instruct.Q4_1.gguf") },
  { id: "qwen3-0.6b", label: "Qwen3 0.6B", gb: 0.6, url: hf("Qwen/Qwen3-0.6B-GGUF", "Qwen3-0.6B-Q8_0.gguf") },
  { id: "qwen3-4b", label: "Qwen3 4B", gb: 2.5, url: hf("Qwen/Qwen3-4B-GGUF", "Qwen3-4B-Q4_K_M.gguf") },
  { id: "qwen3-8b", label: "Qwen3 8B", gb: 5, url: hf("Qwen/Qwen3-8B-GGUF", "Qwen3-8B-Q4_K_M.gguf") },
  { id: "qwen3-14b", label: "Qwen3 14B", gb: 9, url: hf("Qwen/Qwen3-14B-GGUF", "Qwen3-14B-Q4_K_M.gguf") },
  { id: "qwen3-32b", label: "Qwen3 32B", gb: 19.8, url: hf("Qwen/Qwen3-32B-GGUF", "Qwen3-32B-Q4_K_M.gguf") },
];
export const modelUrl = (id) => SPLIT_MODELS.find((m) => m.id === id)?.url;
