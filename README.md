# Patty

A fully offline, in-browser LLM chat app. The language model runs locally in
WebAssembly — there is no API, no network round trip, and no server-side
inference. After the first load (when the model file is downloaded and cached),
the app works with the network disconnected.

Patty bundles [wllama](https://github.com/ngxson/wllama) (a WASM build of
[llama.cpp](https://github.com/ggerganov/llama.cpp)) together with a small
instruction-tuned GGUF model and a minimal TypeScript chat UI. The project is
designed to be built once with Vite and dropped onto any static host —
including a subdirectory path on an existing site.

## Features

- **100% offline inference.** The model and runtime live entirely in the
  browser. No external API or CDN is contacted at runtime.
- **Three bundled models with runtime switcher.** Pick Low / Medium / High
  from the header — the app hot-swaps the model in place. Selection is
  persisted across reloads via `localStorage`.
- **Multi-thread WASM** when the hosting environment provides the required
  cross-origin isolation headers; single-thread fallback otherwise.
- **Subdirectory-safe.** All paths resolve relative to `document.baseURI`, so
  the built `dist/` can be served from `/` or `/some/sub/path/` without code
  changes.
- **No runtime dependencies.** Once built, the `dist/` directory is fully
  self-contained.

## Tech stack

- [Vite 5](https://vitejs.dev/) — dev server and bundler
- TypeScript (strict)
- [`@wllama/wllama`](https://www.npmjs.com/package/@wllama/wllama) — WASM
  llama.cpp runtime
- [`vite-plugin-static-copy`](https://www.npmjs.com/package/vite-plugin-static-copy)
  — copies wllama's prebuilt WASM assets into the build output
- Three bundled models selectable at runtime (all `Q4_K_M`):
  - **Low** — [SmolLM2 360M Instruct](https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF) (~230 MB) *(default)*
  - **Medium** — [Qwen 2.5 0.5B Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF) (~400 MB)
  - **High** — [Gemma 3 1B Instruct](https://huggingface.co/bartowski/google_gemma-3-1b-it-GGUF) (~800 MB)
- Fonts: Poppins, Prata (bundled locally as `woff2`)

## Project structure

```
pattyllm/
├── index.html                 # Entry HTML (relative asset paths)
├── package.json               # Scripts and deps
├── tsconfig.json              # TypeScript config
├── vite.config.ts             # base: './' + COOP/COEP + static-copy
├── scripts/
│   ├── download-model.sh      # One-time GGUF download into public/models/
│   └── download-mlc-model.sh  # One-time MLC/GPU download into public/mlc/
├── public/
│   ├── assets/
│   │   └── logo.svg           # Brand logo (served at ./assets/logo.svg)
│   ├── models/
│   │   └── *.gguf             # CPU (wllama) model weights (git-ignored)
│   └── mlc/                   # GPU (WebLLM) weights + .wasm lib (git-ignored)
└── src/
    ├── main.ts                # App logic: engine selection + chat loop
    ├── engines/               # Engine abstraction (CPU + GPU backends)
    │   ├── types.ts           # Engine interface, hasWebGPU(), budgeting
    │   ├── wllamaEngine.ts    # CPU backend (wllama / WASM)
    │   └── webllmEngine.ts    # GPU backend (WebLLM / WebGPU)
    ├── style.css              # Butter-yellow theme + font faces
    └── assets/
        └── fonts/
            └── *.woff2        # Bundled fonts (hashed by Vite at build time)
```

### What goes where, and why

- **`public/`** — files served verbatim at the site root. The model and logo
  live here because they are referenced directly at runtime and should not be
  processed or renamed by Vite.
- **`src/assets/fonts/`** — fonts are imported from the source tree so Vite
  can fingerprint them and rewrite the `url(...)` references in `style.css`.
  This keeps their cache keys tied to their content hash.
- **Wllama WASM** — `vite-plugin-static-copy` copies the runtime files from
  `node_modules/@wllama/wllama/esm/{single,multi}-thread/` into
  `dist/wllama/...` during `vite build`, so the built app never references
  `node_modules`.

## Prerequisites

- Node.js 18 or newer
- A POSIX shell (for `download-model.sh`)
- `curl` (used by the model download script)
- ~1 GB of free disk space for the model

## Setup and running locally

```bash
# 1. Install JS dependencies
npm install

# 2. One-time model download (~770 MB into public/models/)
npm run fetch-model

# 3. Start the dev server
npm run dev
```

Vite will print a local URL (typically `http://localhost:5173`). Open it and
wait for the status badge to flip from `LOADING MODEL…` to `READY`. The first
page load downloads the model file; subsequent loads hit the browser cache.

### Production build

```bash
npm run build     # typechecks + bundles to dist/
npm run preview   # serves dist/ locally on http://localhost:4173
```

`npm run preview` applies the same COOP/COEP headers as the dev server, so
multi-threaded WASM will work there too. The `dist/` output can be copied to
any static host afterward.

## Cross-origin isolation (COOP/COEP)

Multi-threaded llama.cpp uses `SharedArrayBuffer`, which browsers only expose
to [cross-origin isolated](https://web.dev/articles/coop-coep) pages. That
requires the hosting server to send:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The Vite dev and preview servers already send these (see `vite.config.ts`).
If your production host does not set them, wllama will transparently fall
back to single-threaded inference — it still works, just slower.

## Secure context, OPFS, and the HTTP fallback

Wllama's default loader caches model files in the browser's [Origin Private
File System (OPFS)](https://developer.mozilla.org/docs/Web/API/File_System_API/Origin_private_file_system),
which is only exposed to [secure contexts](https://developer.mozilla.org/docs/Web/Security/Secure_Contexts).
Secure contexts are:

- `https://...` (any hostname, real or self-signed cert), or
- `http://localhost` / `http://127.0.0.1`

On any other `http://` origin, `navigator.storage` is `undefined` and the
default wllama loader fails with:

```
Model load failed: TypeError: Cannot read properties of undefined (reading 'getDirectory')
```

**Patty detects this case and automatically falls back** (see
`src/main.ts:canUseOpfs`). When `window.isSecureContext` is `false`, the app
streams the GGUF with `fetch()` and passes a `Blob` directly to
`wllama.loadModel([blob])`, skipping OPFS entirely. The app works on a plain
`http://patty.lan/` deployment with no code change.

Trade-offs of the fallback path:

- **No OPFS persistence.** Repeat page loads rely on the browser's HTTP
  cache rather than OPFS. Set long `Cache-Control` on the `.gguf` files in
  your server config (they're immutable) to keep reloads fast.
- **Transient memory spike.** The whole model is held as a `Blob` before
  wllama maps it into WASM memory, so peak RAM during load is a bit higher
  than the OPFS path.
- **No wllama integrity checks or shard merging.** Not relevant for the
  single-file GGUFs Patty ships, but worth knowing if you extend the model
  catalog with sharded weights.

If you'd prefer the OPFS path on a LAN appliance, serving the same build
over HTTPS with a self-signed cert (e.g. via `mkcert`) is enough — the
secure-context check only cares that the origin is `https://`, not that the
cert chains to a public root.

### Example: nginx

```nginx
server {
    listen 443 ssl;
    server_name patty.local;

    ssl_certificate     /etc/ssl/patty/cert.pem;
    ssl_certificate_key /etc/ssl/patty/key.pem;

    root /var/www/patty;   # your built dist/
    index index.html;

    # Required for multi-threaded WASM (SharedArrayBuffer).
    # Without these, wllama falls back to single-thread — still works.
    add_header Cross-Origin-Opener-Policy   "same-origin"   always;
    add_header Cross-Origin-Embedder-Policy "require-corp"  always;

    location / {
        try_files $uri $uri/ =404;
    }
}
```

## Deploying to a subdirectory

The project is configured so the built `dist/` can live at any path. Two
things make this work:

1. `vite.config.ts` sets `base: './'`, so the generated `index.html`
   references its assets with relative URLs.
2. `src/main.ts` resolves the model and WASM URLs via
   `new URL(path, document.baseURI).href`, so they are absolute at runtime
   (Web Workers require absolute URLs) but still anchored to whatever path
   the page is actually served from.

If you are deploying under a bare directory URL, make sure the server
canonicalizes it with a trailing slash (for example `/apps/patty` →
`/apps/patty/`). If that is awkward to configure, add
`<base href="./">` to `index.html` as a belt-and-braces fallback.

## Model switcher

Patty ships with three tiers wired up in the header as a segmented control:

| Tier | Model | Size | Notes |
| --- | --- | --- | --- |
| Low | SmolLM2 360M Instruct (Q4_K_M) | ~230 MB | Default. Fastest, small brain. |
| Medium | Qwen 2.5 0.5B Instruct (Q4_K_M) | ~400 MB | Good size/quality. |
| High | Gemma 3 1B Instruct (Q4_K_M) | ~800 MB | Slowest, most coherent. |

All three tiers also have an optional [GPU variant](#experimental-gpu-acceleration-webgpu--webllm)
used automatically when WebGPU is available.

Clicking a tier unloads the current model, loads the new one, and clears the
chat history (different models have different chat templates and context
windows, so mixing histories would be confusing). The last-used tier is saved
to `localStorage` under the key `patty.tier`.

All three files are fetched by `npm run fetch-model` into `public/models/`.
Total disk footprint is roughly 1.4 GB.

### Changing or adding models

The model catalog lives at the top of `src/main.ts` in the `MODELS` constant.
To replace a tier, edit its `file` and metadata fields and add a matching
`fetch` line to `scripts/download-model.sh`. Any GGUF whose architecture is
supported by the bundled wllama's llama.cpp build will work.

Practical ceiling: keep each file under ~1.5 GB for a reasonable first-load
experience, and be aware that some older devices cap WASM memory near 2–4 GB,
which limits how large a model the app can actually load.

### Experimental: GPU acceleration (WebGPU / WebLLM)

The default engine is wllama, which runs **on the CPU** (WASM). wllama has no
GPU backend, so Patty also bundles a second engine — [WebLLM](https://github.com/mlc-ai/web-llm)
(MLC/TVM) — which runs on the **GPU via WebGPU**. The two sit behind a small
`Engine` abstraction in `src/engines/`; `src/main.ts` never talks to either
backend directly.

**All three tiers** have a GPU variant — each is the MLC build of the same
model the tier runs on the CPU:

| Tier | GPU model (MLC, q4f16_1) |
| --- | --- |
| Low | `SmolLM2-360M-Instruct-q4f16_1-MLC` |
| Medium | `Qwen2.5-0.5B-Instruct-q4f16_1-MLC` |
| High | `gemma3-1b-it-q4f16_1-MLC` |

When you select a tier, Patty uses the GPU if WebGPU is available and falls
back to CPU otherwise. The status badge shows which engine is active
(`READY · GPU` / `READY · CPU`).

GPU weights are **separate from the GGUFs** (MLC format, not GGUF) and are
**not** downloaded by `npm run fetch-model`. Fetch them once:

```bash
npm run fetch-mlc   # ~1.4 GB into public/mlc/ (weights + compiled WebGPU libs)
```

Notes and caveats:

- **Self-hosted, offline.** Like the GGUFs, the MLC weights and the per-model
  `.wasm` library are served locally from `public/mlc/` — Patty never reaches a
  CDN at runtime. After the first load WebLLM also caches the weights in the
  browser's Cache API.
- **Secure context required.** `navigator.gpu` (and the Cache API) only exist
  on `https://` or `localhost`. On a plain-HTTP origin WebGPU is unavailable,
  so Patty stays on the CPU engine — consistent with the OPFS fallback below.
- **q4f16_1 needs `shader-f16`.** Most modern GPUs support it; if an adapter
  doesn't, the GPU load throws and Patty falls back to the CPU model for that
  tier automatically.
- **Version-pinned.** The weights repos and the model-lib `.wasm` files are
  pinned to `@mlc-ai/web-llm` 0.2.84 (`web-llm-models/v0_2_84/base`). If you
  bump the dependency, re-derive the URLs (see the comment in
  `scripts/download-mlc-model.sh`) and update the `gpu` entries in
  `src/main.ts`.
- Set a long `Cache-Control` on `public/mlc/**` in production, same as the
  `.gguf` files.

## Browser support

Tested targets: recent Chrome, Edge, Firefox, and Safari (desktop and mobile).

- Chrome / Edge: multi-threaded when COOP/COEP are set, otherwise
  single-threaded.
- Firefox: same behavior.
- Safari: single-threaded only on older versions; recent Safari supports
  `SharedArrayBuffer` under the same COOP/COEP requirements.

`file://` loading is not supported — serve the built `dist/` from an HTTP
server (local or remote).

## npm scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Start Vite dev server with HMR and COOP/COEP headers |
| `npm run build` | Typecheck and build to `dist/` |
| `npm run preview` | Serve `dist/` locally for a production smoke test |
| `npm run fetch-model` | Download the GGUF (CPU) models into `public/models/` |
| `npm run fetch-mlc` | Download the GPU (WebGPU/WebLLM) model into `public/mlc/` |

## Credits

- [wllama](https://github.com/ngxson/wllama) by @ngxson — the WASM runtime
  that makes this possible.
- [llama.cpp](https://github.com/ggerganov/llama.cpp) — upstream inference
  engine.
- [SmolLM2](https://huggingface.co/HuggingFaceTB) by Hugging Face,
  [Qwen 2.5](https://qwenlm.github.io/) by Alibaba, and
  [Gemma 3](https://ai.google.dev/gemma) by Google. GGUF quants from
  [Bartowski](https://huggingface.co/bartowski) and the official model repos.
- Visual design inspired by [likebutter.app](https://likebutter.app), whose
  butter logo is reused here.

## License

The source code in this repository is licensed under the
[Apache License, Version 2.0](./LICENSE). See the `LICENSE` file for the
full text.

```
Copyright 2026 The Patty Authors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0
```

The Apache 2.0 license covers only the code authored in this repository.
Third-party assets bundled or referenced by the app are governed by their
own upstream licenses, which you must also comply with when redistributing
the built application:

- **SmolLM2 model weights** — Apache 2.0
- **Qwen 2.5 model weights** — Apache 2.0
- **Gemma 3 model weights** — [Gemma Terms of Use](https://ai.google.dev/gemma/terms)
- **wllama / llama.cpp runtime** — MIT License
- **Poppins, Prata fonts** — [SIL Open Font License 1.1](https://openfontlicense.org/)
- **Butter logo** — reused from [likebutter.app](https://likebutter.app);
  check with the upstream project before redistributing.
