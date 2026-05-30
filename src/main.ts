import { extractFile, type ExtractResult } from './fileExtract';
import { hasWebGPU, type ChatMessage, type Engine } from './engines/types';
import { WllamaEngine } from './engines/wllamaEngine';
// WebLLMEngine is imported dynamically in loadTier() so @mlc-ai/web-llm
// (several MB) is code-split into its own chunk and only fetched when the
// GPU path is actually taken — CPU-only users never download it.

type Tier = 'low' | 'medium' | 'high';

// A GPU (WebLLM/WebGPU) variant of a tier. Present only on tiers that have
// MLC weights bundled under public/mlc/. When set and WebGPU is available,
// loadTier() prefers this over the CPU (wllama) GGUF path.
//
// All MLC assets are fetched by `npm run fetch-mlc` and pinned to the
// installed @mlc-ai/web-llm (0.2.84). NOTE: weightsDir points at the parent
// dir, but WebLLM's cleanModelUrl() appends "resolve/main/", so the files are
// actually served from public/mlc/<id>/resolve/main/ (see
// scripts/download-mlc-model.sh).
type GpuModel = {
  modelId: string; // MLC model_id (matches the weights' mlc-chat-config.json)
  weightsDir: string; // dir under public/ with the MLC weight shards
  modelLib: string; // compiled per-model WebGPU .wasm under public/
};

type ModelDef = {
  tier: Tier;
  label: string;
  family: string;
  sizeLabel: string;
  file: string; // GGUF for the wllama/CPU path
  gpu?: GpuModel; // optional WebLLM/GPU path
};

const MODELS: Record<Tier, ModelDef> = {
  low: {
    tier: 'low',
    label: 'Low',
    family: 'SmolLM2 360M',
    sizeLabel: '~230 MB',
    file: 'SmolLM2-360M-Instruct-Q4_K_M.gguf',
    gpu: {
      modelId: 'SmolLM2-360M-Instruct-q4f16_1-MLC',
      weightsDir: 'mlc/SmolLM2-360M-Instruct-q4f16_1-MLC',
      modelLib: 'mlc/libs/SmolLM2-360M-Instruct-q4f16_1_cs1k-webgpu.wasm',
    },
  },
  medium: {
    tier: 'medium',
    label: 'Medium',
    family: 'Qwen 2.5 0.5B',
    sizeLabel: '~400 MB',
    file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    gpu: {
      modelId: 'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
      weightsDir: 'mlc/Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
      modelLib: 'mlc/libs/Qwen2-0.5B-Instruct-q4f16_1_cs1k-webgpu.wasm',
    },
  },
  high: {
    tier: 'high',
    label: 'High',
    family: 'Gemma 3 1B',
    sizeLabel: '~800 MB',
    file: 'google_gemma-3-1b-it-Q4_K_M.gguf',
    gpu: {
      modelId: 'gemma3-1b-it-q4f16_1-MLC',
      weightsDir: 'mlc/gemma3-1b-it-q4f16_1-MLC',
      modelLib: 'mlc/libs/gemma3-1b-it-q4f16_1_cs1k-webgpu.wasm',
    },
  },
};

const DEFAULT_TIER: Tier = 'low';
const TIER_STORAGE_KEY = 'patty.tier';

// Bumped from the wllama default of 1024 so attached files have room to fit.
// All three bundled models comfortably support 4K context.
const MODEL_N_CTX = 1024;
// The GPU (WebLLM) path gets a larger window than the CPU/WASM path. WebLLM
// keeps the KV cache across turns and, in full-context mode, silently halts
// generation once filledKVCacheLength hits context_window_size (finish reason
// "length", logged not thrown) — at 1024 that exhausts after one or two
// replies. 4096 matches MLC's own prebuilt overrides for these models and the
// GPU has the memory; the CPU path stays at 1024 to keep WASM memory modest.
const GPU_N_CTX = 4096;
// Reserve headroom for the response and chat template overhead when deciding
// whether an attachment needs to be truncated.
const RESPONSE_RESERVE_TOKENS = 768;
// Tokens the model may generate per reply (passed to engine.chat()).
const CHAT_MAX_TOKENS = 512;
// Safety margin (BOS, system prefix, per-turn role markers, the generation-
// prompt suffix) added on top of CHAT_MAX_TOKENS when trimming history, so the
// prompt never crowds the reply out of the context window.
const PROMPT_TOKEN_MARGIN = 96;

const SYSTEM_PROMPT =
  'You are a helpful, concise assistant named Patty, running entirely offline in the user\'s browser. There is no internet, there is only you.';

let history: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];

const $status = document.getElementById('status') as HTMLSpanElement;
const $messages = document.getElementById('messages') as HTMLElement;
const $form = document.getElementById('composer') as HTMLFormElement;
const $input = document.getElementById('input') as HTMLTextAreaElement;
const $send = document.getElementById('send') as HTMLButtonElement;
const $tierSwitcher = document.getElementById('tier-switcher') as HTMLElement;
const $modelName = document.getElementById('model-name') as HTMLElement;
const $engineBadge = document.getElementById('engine-badge') as HTMLElement;
const $attach = document.getElementById('attach') as HTMLButtonElement;
const $fileInput = document.getElementById('file-input') as HTMLInputElement;
const $attachmentArea = document.getElementById('attachment-area') as HTMLElement;

type Attachment = {
  name: string;
  sizeBytes: number;
  text: string;
  tokenCount: number;
  truncated: boolean;
};

let pendingAttachment: Attachment | null = null;

function setStatus(text: string) {
  $status.textContent = text;
}

function setModelLabel(model: ModelDef) {
  $modelName.textContent = `${model.family} · ${model.sizeLabel}`;
}

function appendMessage(role: 'user' | 'assistant', content: string): HTMLElement {
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  const roleLabel = document.createElement('span');
  roleLabel.className = 'role';
  roleLabel.textContent = role === 'assistant' ? 'patty' : role;
  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = content;
  el.appendChild(roleLabel);
  el.appendChild(body);
  $messages.appendChild(el);
  $messages.scrollTop = $messages.scrollHeight;
  return body;
}

function appendAssistantPlaceholder(): { el: HTMLElement; body: HTMLElement } {
  const el = document.createElement('div');
  el.className = 'msg assistant typing';
  const roleLabel = document.createElement('span');
  roleLabel.className = 'role';
  roleLabel.textContent = 'patty';
  const body = document.createElement('span');
  body.className = 'body';
  const dots = document.createElement('span');
  dots.className = 'typing-dots';
  dots.setAttribute('aria-label', 'patty is typing');
  dots.innerHTML = '<i></i><i></i><i></i>';
  el.appendChild(roleLabel);
  el.appendChild(body);
  el.appendChild(dots);
  $messages.appendChild(el);
  $messages.scrollTop = $messages.scrollHeight;
  return { el, body };
}

function showLoader(model: ModelDef) {
  hideLoader();
  const el = document.createElement('div');
  el.id = 'loader';
  el.className = 'indeterminate';
  const title = document.createElement('div');
  title.className = 'loader-title';
  title.textContent = `Loading ${model.family}`;
  const size = document.createElement('div');
  size.className = 'loader-size';
  size.textContent = model.sizeLabel;
  const bar = document.createElement('div');
  bar.className = 'loader-bar';
  const fill = document.createElement('div');
  fill.className = 'loader-fill';
  bar.appendChild(fill);
  const pct = document.createElement('div');
  pct.className = 'loader-pct';
  pct.textContent = 'preparing…';
  el.append(title, size, bar, pct);
  $messages.appendChild(el);
}

function updateLoader(loaded: number, total: number, text?: string) {
  const loader = document.getElementById('loader');
  if (!loader) return;
  const fill = loader.querySelector<HTMLElement>('.loader-fill');
  const pctEl = loader.querySelector<HTMLElement>('.loader-pct');
  if (total > 0) {
    loader.classList.remove('indeterminate');
    const pct = Math.round((loaded / total) * 100);
    if (fill) fill.style.width = `${pct}%`;
    // WebLLM supplies a human-readable status; prefer it over the bare %.
    if (pctEl) pctEl.textContent = text ?? `${pct}%`;
  } else {
    if (pctEl) pctEl.textContent = text ?? `${(loaded / 1048576).toFixed(1)} MB`;
  }
}

function hideLoader() {
  document.getElementById('loader')?.remove();
}

function clearMessages() {
  $messages.replaceChildren();
  history = [{ role: 'system', content: SYSTEM_PROMPT }];
  clearAttachment();
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clearAttachment() {
  pendingAttachment = null;
  $attachmentArea.replaceChildren();
  $attachmentArea.hidden = true;
  $fileInput.value = '';
}

function renderAttachmentPill(att: Attachment) {
  $attachmentArea.replaceChildren();
  const pill = document.createElement('div');
  pill.className = 'attachment-pill' + (att.truncated ? ' truncated' : '');

  const meta = document.createElement('div');
  meta.className = 'att-meta';
  const nameEl = document.createElement('span');
  nameEl.className = 'att-name';
  nameEl.textContent = att.name;
  const sizeEl = document.createElement('span');
  sizeEl.className = 'att-size';
  sizeEl.textContent = `${humanSize(att.sizeBytes)} · ${att.tokenCount.toLocaleString()} tokens${att.truncated ? ' (truncated to fit)' : ''}`;
  meta.append(nameEl, sizeEl);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'att-remove';
  remove.setAttribute('aria-label', 'Remove attachment');
  remove.textContent = '×';
  remove.addEventListener('click', () => clearAttachment());

  pill.append(meta, remove);
  $attachmentArea.appendChild(pill);
  $attachmentArea.hidden = false;
}

function renderAttachmentStatus(text: string) {
  $attachmentArea.replaceChildren();
  const el = document.createElement('div');
  el.className = 'attachment-pill pending';
  const meta = document.createElement('div');
  meta.className = 'att-meta';
  const nameEl = document.createElement('span');
  nameEl.className = 'att-name';
  nameEl.textContent = text;
  meta.append(nameEl);
  el.append(meta);
  $attachmentArea.appendChild(el);
  $attachmentArea.hidden = false;
}

async function handleFilePicked(file: File) {
  renderAttachmentStatus(`reading ${file.name}…`);
  let extracted: ExtractResult;
  try {
    extracted = await extractFile(file);
  } catch (err) {
    console.error(err);
    clearAttachment();
    appendMessage(
      'assistant',
      `Couldn't read that file: ${(err as Error).message}`,
    );
    return;
  }
  const rawText = extracted.text.trim();
  if (!rawText) {
    clearAttachment();
    appendMessage('assistant', `No readable text found in ${file.name}.`);
    return;
  }

  // Budget extracted text against the active engine's context window so the
  // chat template + response still have room. The engine truncates from the
  // end if needed (wllama tokenizes; WebLLM char-estimates). Falls back to the
  // CPU window if no engine is loaded yet.
  const ctx = engine?.contextTokens ?? MODEL_N_CTX;
  const budget = Math.max(256, ctx - RESPONSE_RESERVE_TOKENS);
  const budgeted = engine
    ? await engine.budgetText(rawText, budget)
    : { text: rawText, tokenCount: Math.ceil(rawText.length / 4), truncated: false };

  pendingAttachment = {
    name: file.name,
    sizeBytes: file.size,
    text: budgeted.text,
    tokenCount: budgeted.tokenCount,
    truncated: budgeted.truncated,
  };
  renderAttachmentPill(pendingAttachment);
  $input.focus();
}

function setUiEnabled(enabled: boolean) {
  $input.disabled = !enabled;
  $send.disabled = !enabled;
  $attach.disabled = !enabled;
  for (const btn of $tierSwitcher.querySelectorAll<HTMLButtonElement>('button')) {
    btn.disabled = !enabled;
  }
}

function readStoredTier(): Tier {
  try {
    const saved = localStorage.getItem(TIER_STORAGE_KEY);
    if (saved && (saved === 'low' || saved === 'medium' || saved === 'high')) {
      return saved;
    }
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_TIER;
}

function saveTier(tier: Tier) {
  try {
    localStorage.setItem(TIER_STORAGE_KEY, tier);
  } catch {
    /* storage unavailable */
  }
}

function highlightTier(tier: Tier) {
  for (const btn of $tierSwitcher.querySelectorAll<HTMLButtonElement>('button')) {
    btn.classList.toggle('active', btn.dataset.tier === tier);
  }
}

let engine: Engine | null = null;
let currentTier: Tier = readStoredTier();
let modelReady = false;

function setReadyStatus() {
  setStatus(engine?.kind === 'gpu' ? 'ready · GPU' : 'ready · CPU');
}

// Compact engine indicator for the tier-bar. The verbose #status badge is
// hidden on narrow screens, so this is how mobile surfaces GPU vs CPU.
// Empty string => hidden (CSS), used while (re)loading before a kind is known.
function setEngineBadge(kind: Engine['kind'] | null) {
  $engineBadge.textContent = kind ? kind.toUpperCase() : '';
  $engineBadge.dataset.kind = kind ?? '';
}

async function loadTier(tier: Tier) {
  const model = MODELS[tier];
  currentTier = tier;
  modelReady = false;
  saveTier(tier);
  highlightTier(tier);
  setModelLabel(model);
  setEngineBadge(null);
  setUiEnabled(false);
  clearMessages();
  showLoader(model);

  // Tear down any previous engine (releases the GPU context / wllama worker).
  if (engine) {
    setStatus('unloading…');
    try {
      await engine.unload();
    } catch (err) {
      console.warn('engine unload failed', err);
    }
    engine = null;
  }

  const reportProgress = (loaded: number, total: number, text?: string) => {
    const pct = total ? Math.round((loaded / total) * 100) : 0;
    setStatus(`loading ${model.label.toLowerCase()}… ${pct}%`);
    updateLoader(loaded, total, text);
  };

  // Prefer the GPU (WebLLM) path when this tier has MLC weights bundled and
  // the browser exposes WebGPU; otherwise use the CPU (wllama) GGUF path.
  const wantGpu = !!model.gpu && (await hasWebGPU());

  setStatus(`loading ${model.label.toLowerCase()}…`);
  try {
    if (wantGpu) {
      try {
        const { WebLLMEngine } = await import('./engines/webllmEngine');
        engine = new WebLLMEngine({ ...model.gpu!, nCtx: GPU_N_CTX });
        await engine.load(reportProgress);
      } catch (gpuErr) {
        // WebGPU is present but the GPU load failed (e.g. the adapter lacks
        // shader-f16) — fall back to the CPU model for this tier.
        console.warn('GPU load failed — falling back to CPU', gpuErr);
        try {
          await engine?.unload();
        } catch {
          /* ignore */
        }
        engine = new WllamaEngine(model.file, MODEL_N_CTX);
        await engine.load(reportProgress);
      }
    } else {
      engine = new WllamaEngine(model.file, MODEL_N_CTX);
      await engine.load(reportProgress);
    }
    hideLoader();
    modelReady = true;
    setReadyStatus();
    setEngineBadge(engine.kind);
    $input.placeholder = 'Ask anything…';
    setUiEnabled(true);
    $input.focus();
  } catch (err) {
    console.error(err);
    hideLoader();
    setStatus('error — see console');
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    appendMessage(
      'assistant',
      `Model load failed.\n\n${msg}\n\nCheck the browser console for the full stack. If model files are missing, run \`npm run fetch-model\` (CPU) or \`npm run fetch-mlc\` (GPU).`,
    );
    // Re-enable the switcher so the user can try a different tier.
    for (const btn of $tierSwitcher.querySelectorAll<HTMLButtonElement>('button')) {
      btn.disabled = false;
    }
  }
}

// Trim chat history so the prompt fits the engine's context window, leaving
// room for the reply. Without this the KV cache fills across turns and
// generation silently halts (WebLLM stops at finish reason "length") or
// overflows (wllama). Keeps the system prompt plus as many of the most-recent
// messages as fit, dropping the oldest turns first. The on-screen transcript
// is unaffected — this only bounds what the model is asked to attend to.
async function trimHistoryToFit(
  eng: Engine,
  msgs: ChatMessage[],
): Promise<ChatMessage[]> {
  const budget = eng.contextTokens - CHAT_MAX_TOKENS - PROMPT_TOKEN_MARGIN;
  if (budget <= 0) return msgs; // context too small to trim sensibly

  const system = msgs[0]?.role === 'system' ? msgs[0] : null;
  const rest = system ? msgs.slice(1) : msgs;

  // Each message also costs a few tokens of chat-template scaffolding.
  const PER_MESSAGE_OVERHEAD = 8;
  const cost = async (m: ChatMessage) =>
    (await eng.countTokens(m.content)) + PER_MESSAGE_OVERHEAD;

  let used = system ? await cost(system) : 0;
  const keptReversed: ChatMessage[] = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const c = await cost(rest[i]);
    // Always keep the most recent message (the current prompt), even if it
    // alone exceeds the budget (e.g. a large attachment).
    if (keptReversed.length > 0 && used + c > budget) break;
    used += c;
    keptReversed.push(rest[i]);
  }
  keptReversed.reverse();
  // Don't leave the post-system history starting on a dangling assistant turn
  // whose user message was trimmed away — some chat templates dislike it.
  while (keptReversed.length && keptReversed[0].role === 'assistant') {
    keptReversed.shift();
  }

  return system ? [system, ...keptReversed] : keptReversed;
}

async function sendPrompt(text: string) {
  const attachment = pendingAttachment;
  const promptText = attachment
    ? `The user attached a file named "${attachment.name}"${attachment.truncated ? ' (truncated to fit the context window)' : ''}. Its contents are between the triple-dash markers below.\n\n---\n${attachment.text}\n---\n\n${text}`
    : text;
  const displayText = attachment
    ? `[attached: ${attachment.name} · ${attachment.tokenCount.toLocaleString()} tokens${attachment.truncated ? ', truncated' : ''}]\n\n${text}`
    : text;

  history.push({ role: 'user', content: promptText });
  appendMessage('user', displayText);
  if (attachment) clearAttachment();
  const { el: msgEl, body } = appendAssistantPlaceholder();
  setStatus('generating…');
  setUiEnabled(false);

  let full = '';
  const stopTyping = () => {
    if (!msgEl.classList.contains('typing')) return;
    msgEl.classList.remove('typing');
    msgEl.querySelector('.typing-dots')?.remove();
  };
  try {
    if (!engine) throw new Error('No model loaded');
    // Drop oldest turns that no longer fit before handing history to the model.
    history = await trimHistoryToFit(engine, history);
    full = await engine.chat(
      history,
      (text) => {
        stopTyping();
        full = text; // keep partial output so a mid-stream error preserves it
        body.textContent = text;
        $messages.scrollTop = $messages.scrollHeight;
      },
      { maxTokens: CHAT_MAX_TOKENS, temp: 0.7, topP: 0.9 },
    );
    stopTyping();
    history.push({ role: 'assistant', content: full });
    setReadyStatus();
  } catch (err) {
    console.error(err);
    stopTyping();
    body.textContent = full + `\n\n[error: ${(err as Error).message}]`;
    setStatus('error');
  } finally {
    setUiEnabled(true);
    $input.focus();
  }
}

function initTierSwitcher() {
  for (const tier of Object.keys(MODELS) as Tier[]) {
    const model = MODELS[tier];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.tier = tier;
    btn.innerHTML = `<span class="t-label">${model.label}</span><span class="t-family">${model.family}</span>`;
    btn.title = `${model.family} (${model.sizeLabel})`;
    btn.addEventListener('click', () => {
      if (tier === currentTier && modelReady) return;
      void loadTier(tier);
    });
    $tierSwitcher.appendChild(btn);
  }
  highlightTier(currentTier);
}

$form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $input.value.trim();
  if (!text && !pendingAttachment) return;
  const finalText = text || (pendingAttachment ? 'Please summarize the attached file.' : '');
  $input.value = '';
  void sendPrompt(finalText);
});

$attach.addEventListener('click', () => {
  if ($attach.disabled) return;
  $fileInput.click();
});

$fileInput.addEventListener('change', () => {
  const file = $fileInput.files?.[0];
  if (!file) return;
  void handleFilePicked(file);
});

$input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $form.requestSubmit();
  }
});

initTierSwitcher();
void loadTier(currentTier);
