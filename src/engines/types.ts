// The inference-engine abstraction. Patty has two backends behind this
// contract: WllamaEngine (CPU / WASM llama.cpp) and WebLLMEngine
// (GPU / WebGPU via MLC). main.ts only ever talks to an `Engine`, never to a
// backend directly, so the rest of the app is engine-agnostic.

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

// Progress reporter for model loading. Byte-based loaders (wllama) pass
// loaded/total in bytes. Engines that only know a fraction (WebLLM) pass a
// 0..1 value as `loaded` with `total` = 1, plus a human-readable `text`.
export type LoadProgress = (loaded: number, total: number, text?: string) => void;

export interface ChatOptions {
  maxTokens: number;
  temp: number;
  topP: number;
}

// Result of fitting attachment text into the model's context budget.
export interface BudgetedText {
  text: string;
  tokenCount: number;
  truncated: boolean;
}

export interface Engine {
  // 'cpu' = wllama/WASM, 'gpu' = WebLLM/WebGPU. Drives the status label.
  readonly kind: 'cpu' | 'gpu';

  // The model's context window, in tokens. main.ts budgets chat history and
  // attachment text against this so the prompt never crowds out the response.
  readonly contextTokens: number;

  // Load the model. Reports progress; resolves when ready to chat.
  load(onProgress: LoadProgress): Promise<void>;

  // Stream a chat completion. `onToken` is called with the full text so far
  // on each update; resolves with the final text.
  chat(
    history: ChatMessage[],
    onToken: (full: string) => void,
    opts: ChatOptions,
  ): Promise<string>;

  // Fit `text` into at most `maxTokens`, truncating from the end if needed.
  // Encapsulates tokenize/detokenize so callers don't depend on a backend
  // having a tokenizer (WebLLM doesn't expose one — it char-estimates).
  budgetText(text: string, maxTokens: number): Promise<BudgetedText>;

  // Count the tokens in `text`. Real tokenization on wllama; a ~4-chars/token
  // estimate on WebLLM (which exposes no tokenizer). Used to trim chat history
  // to fit the context window.
  countTokens(text: string): Promise<number>;

  // Release the model / GPU context.
  unload(): Promise<void>;
}

// Returns true only when WebGPU is usable. Note: navigator.gpu is exposed
// only in secure contexts, so this is implicitly false on plain-http
// origins — which is also where wllama's OPFS path is unavailable, so the
// app stays consistent (insecure origin => CPU engine, HTTP-cache loads).
export async function hasWebGPU(): Promise<boolean> {
  const gpu = (navigator as Navigator & {
    gpu?: { requestAdapter(): Promise<unknown> };
  }).gpu;
  if (!gpu) return false;
  try {
    return !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

// ~4-chars-per-token estimate — the shared fallback when no tokenizer exists.
export function charEstimateCount(text: string): number {
  return Math.ceil(text.length / 4);
}

// Char-based budgeting fallback used when no tokenizer is available. Mirrors
// the ~4-chars-per-token heuristic the app used before the engine split.
export function charEstimateBudget(text: string, maxTokens: number): BudgetedText {
  const charBudget = maxTokens * 4;
  if (text.length > charBudget) {
    return { text: text.slice(0, charBudget), tokenCount: maxTokens, truncated: true };
  }
  return { text, tokenCount: charEstimateCount(text), truncated: false };
}
