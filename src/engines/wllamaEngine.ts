import { Wllama } from '@wllama/wllama';
import {
  charEstimateBudget,
  charEstimateCount,
  type BudgetedText,
  type ChatMessage,
  type ChatOptions,
  type Engine,
  type LoadProgress,
} from './types';

// Absolute at runtime: wllama runs in a Web Worker, which can't resolve
// relative URLs (no document.baseURI inside the worker). See CLAUDE.md.
const asset = (path: string) => new URL(path, document.baseURI).href;

const WLLAMA_CONFIG_PATHS = {
  'single-thread/wllama.wasm': asset('wllama/single-thread/wllama.wasm'),
  'multi-thread/wllama.wasm': asset('wllama/multi-thread/wllama.wasm'),
};

// Wllama's default loader caches GGUFs in OPFS, which browsers only expose to
// secure contexts (https:// or localhost). On a plain-http origin we stream
// the file ourselves and hand a Blob directly to loadModel(), bypassing OPFS
// entirely. Trade-off: no persistent cache — relies on the HTTP cache for
// repeat loads. Do not remove this branch (CLAUDE.md).
const canUseOpfs = window.isSecureContext;

async function fetchModelBlob(url: string, onProgress: LoadProgress): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`fetch ${url} failed: HTTP ${res.status} ${res.statusText}`);
  }
  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return new Blob(chunks);
}

// CPU backend: WASM llama.cpp via wllama. The GGUF file lives under
// public/models/ and is loaded by runtime URL.
export class WllamaEngine implements Engine {
  readonly kind = 'cpu' as const;
  private wllama = new Wllama(WLLAMA_CONFIG_PATHS);

  constructor(
    private readonly modelFile: string,
    private readonly nCtx: number,
  ) {}

  get contextTokens(): number {
    return this.nCtx;
  }

  async load(onProgress: LoadProgress): Promise<void> {
    const modelUrl = asset(`models/${this.modelFile}`);
    if (canUseOpfs) {
      await this.wllama.loadModelFromUrl(modelUrl, {
        n_ctx: this.nCtx,
        progressCallback: ({ loaded, total }) => onProgress(loaded, total),
      });
    } else {
      const blob = await fetchModelBlob(modelUrl, onProgress);
      await this.wllama.loadModel([blob], { n_ctx: this.nCtx });
    }
  }

  async chat(
    history: ChatMessage[],
    onToken: (full: string) => void,
    opts: ChatOptions,
  ): Promise<string> {
    const stream = await this.wllama.createChatCompletion(history, {
      nPredict: opts.maxTokens,
      stream: true,
      sampling: { temp: opts.temp, top_p: opts.topP },
    });
    const decoder = new TextDecoder();
    let full = '';
    for await (const chunk of stream) {
      const piece = decoder.decode(chunk.piece, { stream: true });
      if (!piece) continue;
      full += piece;
      onToken(full);
    }
    return full;
  }

  async budgetText(text: string, maxTokens: number): Promise<BudgetedText> {
    let tokens: number[] = [];
    try {
      tokens = await this.wllama.tokenize(text);
    } catch (err) {
      console.warn('tokenize failed, falling back to char estimate', err);
    }
    if (!tokens.length) return charEstimateBudget(text, maxTokens);
    if (tokens.length <= maxTokens) {
      return { text, tokenCount: tokens.length, truncated: false };
    }
    const kept = tokens.slice(0, maxTokens);
    let finalText: string;
    try {
      finalText = await this.wllama.detokenize(kept, true);
    } catch {
      // detokenize can fail on odd byte boundaries — fall back to a char-cut.
      finalText = text.slice(0, maxTokens * 4);
    }
    return { text: finalText, tokenCount: maxTokens, truncated: true };
  }

  async countTokens(text: string): Promise<number> {
    try {
      return (await this.wllama.tokenize(text)).length;
    } catch (err) {
      console.warn('tokenize failed, falling back to char estimate', err);
      return charEstimateCount(text);
    }
  }

  async unload(): Promise<void> {
    if (!this.wllama.isModelLoaded()) return;
    try {
      await this.wllama.exit();
    } catch (err) {
      console.warn('wllama.exit() failed', err);
    }
    // Don't rely on exit() leaving the instance reusable — recreate it.
    this.wllama = new Wllama(WLLAMA_CONFIG_PATHS);
  }
}
