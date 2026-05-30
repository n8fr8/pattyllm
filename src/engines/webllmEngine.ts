import {
  CreateMLCEngine,
  type AppConfig,
  type ChatCompletionMessageParam,
  type InitProgressReport,
  type MLCEngineInterface,
} from '@mlc-ai/web-llm';
import {
  charEstimateBudget,
  charEstimateCount,
  type BudgetedText,
  type ChatMessage,
  type ChatOptions,
  type Engine,
  type LoadProgress,
} from './types';

// Absolute at runtime so the config is subdirectory-safe and passes cleanly
// into WebLLM's worker — same constraint as the wllama asset() helper.
const asset = (path: string) => new URL(path, document.baseURI).href;

export interface WebLLMModelConfig {
  // The MLC model_id, must match the weights' mlc-chat-config.json.
  modelId: string;
  // Directory under public/ holding the MLC weight shards + tokenizer.
  weightsDir: string;
  // The compiled per-model WebGPU library (.wasm) under public/.
  modelLib: string;
  nCtx: number;
}

// GPU backend: MLC/TVM compiled models running on WebGPU via WebLLM.
//
// Offline contract: every URL points at a locally-bundled asset() path, so
// WebLLM never reaches a CDN. After the first load WebLLM also caches the
// weights in the Cache API; both the cache and WebGPU require a secure
// context, which is consistent with how this engine gets selected.
export class WebLLMEngine implements Engine {
  readonly kind = 'gpu' as const;
  private engine: MLCEngineInterface | null = null;

  constructor(private readonly cfg: WebLLMModelConfig) {}

  get contextTokens(): number {
    return this.cfg.nCtx;
  }

  async load(onProgress: LoadProgress): Promise<void> {
    const appConfig: AppConfig = {
      model_list: [
        {
          model: asset(this.cfg.weightsDir),
          model_id: this.cfg.modelId,
          model_lib: asset(this.cfg.modelLib),
          overrides: {
            // WebLLM requires exactly one of context_window_size /
            // sliding_window_size to be positive. Sliding-window models (e.g.
            // Gemma 3, sliding_window_size: 512 in its config) would otherwise
            // conflict with our context_window_size override and throw a
            // WindowSizeConfigurationError. Forcing sliding_window_size: -1 uses
            // full-context mode with our nCtx — matching MLC's own prebuilt
            // gemma3 override — and is a harmless no-op for models that already
            // ship sliding_window_size: -1 (Qwen, SmolLM2).
            context_window_size: this.cfg.nCtx,
            sliding_window_size: -1,
            // The MLC configs ship repetition_penalty: 1 (i.e. off), so small
            // 4-bit models loop badly ("It was… It was… It It It"). llama.cpp
            // (the CPU path) applies a repeat penalty by default, which is why
            // the same model behaves on CPU but degenerates on GPU. Match that
            // default here so GPU output is coherent.
            repetition_penalty: 1.1,
          },
        },
      ],
    };
    this.engine = await CreateMLCEngine(this.cfg.modelId, {
      appConfig,
      // WebLLM reports a 0..1 fraction plus human-readable text, not bytes.
      initProgressCallback: (r: InitProgressReport) =>
        onProgress(r.progress, 1, r.text),
    });
  }

  async chat(
    history: ChatMessage[],
    onToken: (full: string) => void,
    opts: ChatOptions,
  ): Promise<string> {
    if (!this.engine) throw new Error('WebLLM engine not loaded');
    const stream = await this.engine.chat.completions.create({
      messages: history as unknown as ChatCompletionMessageParam[],
      stream: true,
      temperature: opts.temp,
      top_p: opts.topP,
      max_tokens: opts.maxTokens,
    });
    let full = '';
    for await (const chunk of stream) {
      const piece = chunk.choices[0]?.delta?.content ?? '';
      if (!piece) continue;
      full += piece;
      onToken(full);
    }
    return full;
  }

  // WebLLM exposes no standalone tokenizer here, so we char-estimate. This is
  // only ever reached for attachment budgeting, where an estimate is fine.
  async budgetText(text: string, maxTokens: number): Promise<BudgetedText> {
    return charEstimateBudget(text, maxTokens);
  }

  // No tokenizer exposed here, so estimate from character length.
  async countTokens(text: string): Promise<number> {
    return charEstimateCount(text);
  }

  async unload(): Promise<void> {
    if (!this.engine) return;
    try {
      await this.engine.unload();
    } catch (err) {
      console.warn('webllm unload failed', err);
    }
    this.engine = null;
  }
}
