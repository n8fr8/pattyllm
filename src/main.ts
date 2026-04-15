import { Wllama } from '@wllama/wllama';

const asset = (path: string) => new URL(path, document.baseURI).href;

const WLLAMA_CONFIG_PATHS = {
  'single-thread/wllama.wasm': asset('wllama/single-thread/wllama.wasm'),
  'multi-thread/wllama.wasm': asset('wllama/multi-thread/wllama.wasm'),
};

type Tier = 'low' | 'medium' | 'high';

type ModelDef = {
  tier: Tier;
  label: string;
  family: string;
  sizeLabel: string;
  file: string;
};

const MODELS: Record<Tier, ModelDef> = {
  low: {
    tier: 'low',
    label: 'Low',
    family: 'SmolLM2 360M',
    sizeLabel: '~230 MB',
    file: 'SmolLM2-360M-Instruct-Q4_K_M.gguf',
  },
  medium: {
    tier: 'medium',
    label: 'Medium',
    family: 'Qwen 2.5 0.5B',
    sizeLabel: '~400 MB',
    file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
  },
  high: {
    tier: 'high',
    label: 'High',
    family: 'Gemma 3 1B',
    sizeLabel: '~800 MB',
    file: 'google_gemma-3-1b-it-Q4_K_M.gguf',
  },
};

const DEFAULT_TIER: Tier = 'low';
const TIER_STORAGE_KEY = 'patty.tier';

const SYSTEM_PROMPT =
  'You are a helpful, concise assistant named Patty, running entirely offline in the user\'s browser. There is no internet, there is only you.';

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

let history: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];

const $status = document.getElementById('status') as HTMLSpanElement;
const $messages = document.getElementById('messages') as HTMLElement;
const $form = document.getElementById('composer') as HTMLFormElement;
const $input = document.getElementById('input') as HTMLTextAreaElement;
const $send = document.getElementById('send') as HTMLButtonElement;
const $tierSwitcher = document.getElementById('tier-switcher') as HTMLElement;
const $modelName = document.getElementById('model-name') as HTMLElement;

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

function updateLoader(loaded: number, total: number) {
  const loader = document.getElementById('loader');
  if (!loader) return;
  const fill = loader.querySelector<HTMLElement>('.loader-fill');
  const pctEl = loader.querySelector<HTMLElement>('.loader-pct');
  if (total > 0) {
    loader.classList.remove('indeterminate');
    const pct = Math.round((loaded / total) * 100);
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
  } else {
    if (pctEl) pctEl.textContent = `${(loaded / 1048576).toFixed(1)} MB`;
  }
}

function hideLoader() {
  document.getElementById('loader')?.remove();
}

function clearMessages() {
  $messages.replaceChildren();
  history = [{ role: 'system', content: SYSTEM_PROMPT }];
}

function setUiEnabled(enabled: boolean) {
  $input.disabled = !enabled;
  $send.disabled = !enabled;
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

let wllama = new Wllama(WLLAMA_CONFIG_PATHS);
let currentTier: Tier = readStoredTier();

// Wllama's default model loader caches GGUFs in OPFS, which browsers only
// expose to secure contexts (https:// or localhost). On a plain-http origin
// we stream the file ourselves and hand a Blob directly to loadModel(),
// bypassing OPFS entirely. Trade-off: no persistent cache — relies on the
// browser's HTTP cache for repeat loads.
const canUseOpfs = window.isSecureContext;

async function fetchModelBlob(
  url: string,
  onProgress: (loaded: number, total: number) => void,
): Promise<Blob> {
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

async function loadTier(tier: Tier) {
  const model = MODELS[tier];
  const modelUrl = asset(`models/${model.file}`);
  currentTier = tier;
  saveTier(tier);
  highlightTier(tier);
  setModelLabel(model);
  setUiEnabled(false);
  clearMessages();
  showLoader(model);

  if (wllama.isModelLoaded()) {
    setStatus('unloading…');
    try {
      await wllama.exit();
    } catch (err) {
      console.warn('wllama.exit() failed — recreating instance', err);
    }
    wllama = new Wllama(WLLAMA_CONFIG_PATHS);
  }

  setStatus(`loading ${model.label.toLowerCase()}…`);
  const reportProgress = (loaded: number, total: number) => {
    const pct = total ? Math.round((loaded / total) * 100) : 0;
    setStatus(`loading ${model.label.toLowerCase()}… ${pct}%`);
    updateLoader(loaded, total);
  };
  try {
    if (canUseOpfs) {
      await wllama.loadModelFromUrl(modelUrl, {
        progressCallback: ({ loaded, total }) => reportProgress(loaded, total),
      });
    } else {
      const blob = await fetchModelBlob(modelUrl, reportProgress);
      await wllama.loadModel([blob]);
    }
    hideLoader();
    setStatus('ready');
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
      `Model load failed.\n\n${msg}\n\nModel URL: ${modelUrl}\nCheck browser console for full stack. If the file is missing, run \`npm run fetch-model\`.`,
    );
    // Re-enable the switcher so the user can try a different tier.
    for (const btn of $tierSwitcher.querySelectorAll<HTMLButtonElement>('button')) {
      btn.disabled = false;
    }
  }
}

async function sendPrompt(text: string) {
  history.push({ role: 'user', content: text });
  appendMessage('user', text);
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
    const stream = await wllama.createChatCompletion(history, {
      nPredict: 512,
      stream: true,
      sampling: {
        temp: 0.7,
        top_p: 0.9,
      },
    });
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const piece = decoder.decode(chunk.piece, { stream: true });
      if (!piece) continue;
      if (full === '') stopTyping();
      full += piece;
      body.textContent = full;
      $messages.scrollTop = $messages.scrollHeight;
    }
    stopTyping();
    history.push({ role: 'assistant', content: full });
    setStatus('ready');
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
      if (tier === currentTier && wllama.isModelLoaded()) return;
      void loadTier(tier);
    });
    $tierSwitcher.appendChild(btn);
  }
  highlightTier(currentTier);
}

$form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $input.value.trim();
  if (!text) return;
  $input.value = '';
  void sendPrompt(text);
});

$input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $form.requestSubmit();
  }
});

initTierSwitcher();
void loadTier(currentTier);
