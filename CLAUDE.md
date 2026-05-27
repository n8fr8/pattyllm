# Patty — Context for Claude Code

Context and guardrails for future Claude sessions working on this repo.
Human-facing docs are in `README.md`; this file is for Claude.

## What this project is

A fully-offline, in-browser LLM chat app built on
[wllama](https://github.com/ngxson/wllama) (WASM llama.cpp). It ships a
Vite/TypeScript static build that bundles three GGUF models and runs
inference entirely in the user's browser. The app is branded "Patty" with a
butter-yellow visual theme copied from likebutter.app.

## Hard constraints — do not violate

1. **No runtime network calls.** The app must work with the network
   disconnected after first load. Never introduce CDN fonts, CDN scripts,
   external API calls, analytics, telemetry, or remote asset references. All
   assets (fonts, logo, models, WASM) are bundled locally under `public/` or
   `src/assets/`.
2. **Subdirectory-safe paths.** The built `dist/` must work when served from
   any path, including nested subdirectories (`/apps/patty/`). Never
   hard-code root-absolute URLs (`/foo`) in code or HTML. Use:
   - `base: './'` in `vite.config.ts`
   - `new URL(path, document.baseURI).href` for runtime URLs
   - `./foo` in HTML `src`/`href`
3. **Wllama runs in a Web Worker.** Workers cannot parse relative URLs
   (no `document.baseURI` inside them). Any URL passed to wllama — the
   model file, the WASM config paths — must be absolute at runtime.
   The `asset()` helper in `src/main.ts` handles this; use it for anything
   wllama will fetch.
4. **Apache 2.0 license.** Source in this repo is Apache 2.0. Don't
   introduce GPL/AGPL code. Model weights have separate licenses
   documented in `README.md`.

## Architecture — where things live and why

```
public/                    Served verbatim by Vite. Files here are NOT
  assets/logo.svg          processed or hashed — referenced directly at
  models/*.gguf            runtime by their original filenames.

src/
  main.ts                  App entry. Model catalog, switcher, engine
                           selection, chat loop. Talks only to an `Engine`.
  engines/
    types.ts               Engine interface, hasWebGPU(), text-budgeting.
    wllamaEngine.ts        CPU backend (wllama/WASM). Owns the OPFS-vs-blob
                           load branch and tokenize/detokenize budgeting.
    webllmEngine.ts        GPU backend (WebLLM/WebGPU, MLC). Local appConfig.
  style.css                All styling. Imports fonts via relative url().
  assets/fonts/*.woff2     Fonts live HERE (not in public/) so Vite's CSS
                           asset pipeline fingerprints them and rewrites
                           the url() references correctly.

scripts/
  download-model.sh        Fetches all three GGUFs (CPU). Must stay in sync
                           with the MODELS catalog in src/main.ts.
  download-mlc-model.sh    Fetches the MLC weights + WebGPU lib (GPU) into
                           public/mlc/. Pinned to the installed web-llm.

vite.config.ts             base: './', COOP/COEP headers for dev+preview,
                           viteStaticCopy to copy wllama WASM into dist/.
```

**Why fonts are in `src/` but the logo and models are in `public/`:**
fonts need to be processed by Vite's CSS pipeline so the `url()` references
get rewritten for the built output; Vite's `public/` directory is the
correct home for files referenced by literal filename at runtime (the
model files, loaded by dynamic URL; the logo, referenced from HTML).

## The model switcher (important)

Three tiers are defined in `MODELS` at the top of `src/main.ts`:

- **Low** — SmolLM2-360M-Instruct-Q4_K_M.gguf (~230 MB, Bartowski)
- **Medium** — qwen2.5-0.5b-instruct-q4_k_m.gguf (~400 MB, official Qwen)
- **High** — google_gemma-3-1b-it-Q4_K_M.gguf (~800 MB, Bartowski)

All three are verified working with wllama 2.3.7 as of 2026-04-14,
including Gemma 3 (llama.cpp's Gemma 3 arch support is present in this
build). User confirmed on 2026-04-14 that all three load and generate.

**Switch flow** (`loadTier()` in `main.ts`):
1. Disable UI + clear chat history
2. If an engine exists, `await engine.unload()` (releases the GPU context or
   the wllama worker), then drop the reference.
3. Pick the engine for the tier (see the engine abstraction section below)
   and `await engine.load(reportProgress)`.
4. Re-enable UI; status badge shows `ready · GPU` or `ready · CPU`.

Note: the wllama `exit()`-then-**recreate** dance (don't rely on `exit()`
leaving the instance reusable) still happens — it now lives inside
`WllamaEngine.unload()`, not `main.ts`.

History is cleared on switch because different models have different chat
templates and context windows; mixing histories across swaps caused
confusing behavior in early testing.

Selection is persisted to `localStorage` under `patty.tier`, default
`medium`.

**Keeping the catalog in sync:** if you edit `MODELS` in `main.ts`, also
edit `scripts/download-model.sh` so the downloader fetches the new files.
The README's "Model switcher" table documents the current set — update
that too. If you touch a tier's `gpu` entry, keep
`scripts/download-mlc-model.sh` in sync as well.

## The engine abstraction (CPU wllama + GPU WebLLM)

`src/main.ts` does not call wllama (or WebLLM) directly — it talks to an
`Engine` (`src/engines/types.ts`). Two implementations:

- **`WllamaEngine`** (`kind: 'cpu'`) — the original WASM/llama.cpp path.
  Owns the OPFS-vs-blob load branch and `tokenize`/`detokenize` budgeting.
- **`WebLLMEngine`** (`kind: 'gpu'`) — MLC/TVM models on **WebGPU** via
  `@mlc-ai/web-llm`. wllama has **no GPU backend**, which is the whole
  reason this second engine exists.

**Engine selection** (`loadTier()`): prefer GPU when the tier has a `gpu`
entry **and** `hasWebGPU()` is true; otherwise CPU. If a GPU load throws
(e.g. the adapter lacks `shader-f16`), it falls back to `WllamaEngine` for
that tier automatically. **All three tiers** now have a `gpu` entry — each
is the MLC build of the same model family the tier runs on the CPU path:

| Tier | CPU (GGUF) | GPU (MLC, q4f16_1) |
|------|------------|--------------------|
| Low | SmolLM2-360M | `SmolLM2-360M-Instruct-q4f16_1-MLC` |
| Medium | Qwen2.5-0.5B | `Qwen2.5-0.5B-Instruct-q4f16_1-MLC` |
| High | Gemma 3 1B | `gemma3-1b-it-q4f16_1-MLC` |

The MLC repos differ in layout — Gemma 3 ships 15 shards + `tensor-cache.json`
+ `tokenizer.model`; the others ship `ndarray-cache.json` + `vocab.json`/
`merges.txt` — so `download-mlc-model.sh` discovers each repo's file list from
the HF API rather than hard-coding it. WebLLM 0.2.84 reads `tensor-cache.json`.

**Hard rules for the WebLLM path — do not violate:**

- **Local appConfig only — never a CDN.** WebLLM defaults to fetching
  weights from the HuggingFace/MLC CDN. We bundle everything under
  `public/mlc/` and pass an explicit `appConfig.model_list` whose `model`
  and `model_lib` are `asset()` URLs. This is what keeps the offline / no-
  network constraint intact. Do **not** drop the appConfig and rely on a
  prebuilt model id (that would hit the CDN).
- **Secure context.** `navigator.gpu` and WebLLM's Cache API only exist on
  `https://` / `localhost`, so the GPU engine is implicitly unavailable on
  plain-HTTP origins — `hasWebGPU()` returns false there and we use CPU.
  No separate insecure-context handling is needed for the GPU path.
- **Version pinning.** The MLC weights repo and the model-lib `.wasm` are
  pinned to the installed `@mlc-ai/web-llm` (currently 0.2.84,
  `web-llm-models/v0_2_84/base`). When bumping the dep, re-derive the URLs
  from `prebuiltAppConfig` (see the header comment in
  `scripts/download-mlc-model.sh`) and update both that script's `MODELS`
  list and the `gpu` entries in `src/main.ts`.

**Worker:** the GPU engine currently runs on the main thread (the `for await`
stream keeps the UI responsive). `CreateWebWorkerMLCEngine` is the obvious
follow-up if this is productionized.

## OPFS / secure-context fallback

Wllama's `loadModelFromUrl()` caches GGUFs in OPFS, which browsers only
expose to secure contexts (`https://`, `http://localhost`,
`http://127.0.0.1`). On a plain-HTTP origin like `http://patty.lan/`,
`navigator.storage` is `undefined` and the default loader crashes with
"Cannot read properties of undefined (reading 'getDirectory')".

`WllamaEngine` (`src/engines/wllamaEngine.ts`) handles this by branching on
`window.isSecureContext`:

- **Secure context** → `wllama.loadModelFromUrl(url, ...)` (normal path,
  cached in OPFS).
- **Insecure context** → `fetchModelBlob()` streams the file with a plain
  `fetch()` + `ReadableStream` reader for progress, then hands the full
  `Blob` to `wllama.loadModel([blob])`. `loadModel()` passes blobs straight
  into the worker and never touches OPFS
  (`node_modules/@wllama/wllama/src/wllama.ts:540`).

If you are touching the load flow:

- Do **not** remove the `canUseOpfs` branch. It's the whole reason the app
  works on a LAN HTTP deployment.
- Do **not** switch to `loadModelFromUrl({ useCache: false })` as a
  "simpler" alternative — it still routes through ModelManager and still
  writes to OPFS, so it doesn't bypass the secure-context requirement.
- The fallback gives up OPFS persistence; it relies on the HTTP cache for
  repeat loads. Keep long `Cache-Control` on `.gguf` files in server configs
  documented in the README.

## Known gotchas

- **Global `tsc` on PATH can shadow the project's TypeScript.** The `build`
  script in `package.json` uses an explicit
  `node ./node_modules/typescript/bin/tsc` path because the user's PATH had
  an older global TS (< 5.0) that choked on `moduleResolution: "bundler"`.
  The tsconfig is also written to be compatible with older TS (no
  `bundler` resolution, no `allowImportingTsExtensions`).
- **COOP/COEP headers are set in both `server` and `preview`** in
  `vite.config.ts`. If you add a new host or script the build, remember to
  set these or multi-thread WASM won't work (single-thread will still run,
  just slower).
- **The `role` className for assistant messages is literally `assistant`**
  but the visible label in the UI is "patty" (see `appendMessage` in
  `main.ts`). Don't rename the className — CSS and logic depend on it.
- **The error message in the model-load catch used to lie** ("run
  npm run fetch-model"). It now shows the actual error. If adding new
  error paths, keep them honest — the user found a real bug that the lying
  message hid (Worker URL parsing).

## Visual design source of truth

The theme is a deliberate copy of [likebutter.app](https://likebutter.app):

- Background: `#ffdf3f` (butter yellow), deeper mustard `#eecf06`
- Text: `#242424`, muted `#595959`
- Accent: `#6166e9` (purple), hover `#7779ec`
- Fonts: **Poppins** (UI), **Prata** (serif display)
- Buttons: pill shape (`border-radius: 50rem`) — always, to match the
  butter aesthetic
- Card radius: 14–18 px, subtle shadow `0 6px 24px rgba(36,36,36,0.06)`

If the user asks for a visual change, preserve this palette unless they
explicitly ask to change it. The logo is a butter SVG sourced from
likebutter.app and reused here.

## Things I would not do without asking

- Add any network dependency (CDN, analytics, telemetry, remote fonts)
- Introduce a framework (React, Svelte, etc.) — plain TS is deliberate
- Change the default tier (Medium / Qwen 2.5 0.5B) without the user's
  say-so
- Switch the build tool away from Vite
- Add service worker / PWA caching — the offline story currently relies
  on the browser's HTTP cache after first load; a service worker could
  harden it but adds complexity the user hasn't asked for
- Touch the Apache 2.0 license or its copyright line
