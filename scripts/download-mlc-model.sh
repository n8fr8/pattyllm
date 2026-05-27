#!/usr/bin/env bash
# Downloads the GPU (WebLLM / WebGPU) model assets as static files under
# public/mlc/. Run once: `npm run fetch-mlc`. Safe to re-run — skips anything
# already present.
#
# These are MLC-format weights, NOT the GGUFs that the CPU (wllama) path uses.
# Each model's weights repo and its compiled model-lib .wasm are version-matched
# to @mlc-ai/web-llm 0.2.84 (model libs under web-llm-models/v0_2_84/base).
# If you bump @mlc-ai/web-llm, re-derive every model_id + model_lib from its
# prebuiltAppConfig and keep them in sync with the `gpu` entries in src/main.ts:
#   node -e 'const w=require("@mlc-ai/web-llm");
#     w.prebuiltAppConfig.model_list.forEach(m=>
#       console.log(m.model_id, m.model_lib.split("/").pop()))'

set -euo pipefail

MLC_DIR="public/mlc"
LIBS_DIR="${MLC_DIR}/libs"
HF_API="https://huggingface.co/api/models/mlc-ai"
HF_BASE="https://huggingface.co/mlc-ai"
LIB_BASE="https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/v0_2_84/base"

# One line per GPU model: "<MLC model_id> <model-lib .wasm basename>".
# Must stay in sync with the `gpu` entries in src/main.ts.
MODELS=(
  "SmolLM2-360M-Instruct-q4f16_1-MLC SmolLM2-360M-Instruct-q4f16_1_cs1k-webgpu.wasm"
  "Qwen2.5-0.5B-Instruct-q4f16_1-MLC Qwen2-0.5B-Instruct-q4f16_1_cs1k-webgpu.wasm"
  "gemma3-1b-it-q4f16_1-MLC gemma3-1b-it-q4f16_1_cs1k-webgpu.wasm"
)

mkdir -p "${LIBS_DIR}"

fetch() {
  local dest="$1" url="$2"
  if [[ -f "${dest}" ]]; then
    echo "  already present: ${dest##*/}"
    return 0
  fi
  echo "  downloading ${dest##*/}…"
  curl -L --fail --progress-bar -o "${dest}" "${url}"
}

# List a repo's weight files (everything except git/readme metadata) via the HF
# API, so we stay correct across model layouts: some ship ndarray-cache.json,
# newer ones tensor-cache.json, and tokenizer file sets differ per family
# (Gemma has tokenizer.model + added_tokens.json; Qwen/SmolLM2 vocab.json +
# merges.txt). Asking the repo what it contains avoids per-model hard-coding.
repo_files() {
  curl -sL --fail "${HF_API}/$1" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      (JSON.parse(s).siblings||[]).map(x=>x.rfilename)
        .filter(f=>!/^\.|\.md$/i.test(f))
        .forEach(f=>console.log(f));
    });'
}

for entry in "${MODELS[@]}"; do
  read -r id lib <<<"${entry}"
  # WebLLM's cleanModelUrl() unconditionally appends "resolve/main/" to the
  # model URL (it assumes HuggingFace-style hosting), so the weight files must
  # be served from <model>/resolve/main/ — hence the nested dir. The
  # `gpu.weightsDir` in src/main.ts points at the parent; WebLLM adds the
  # resolve/main/ at runtime.
  weights_dir="${MLC_DIR}/${id}/resolve/main"
  mkdir -p "${weights_dir}"

  echo "[gpu] ${id} weights → ${weights_dir}"
  for f in $(repo_files "${id}"); do
    fetch "${weights_dir}/${f}" "${HF_BASE}/${id}/resolve/main/${f}?download=true"
  done

  echo "[gpu] ${id} model lib → ${LIBS_DIR}/${lib}"
  fetch "${LIBS_DIR}/${lib}" "${LIB_BASE}/${lib}"
done

echo "GPU models ready in ${MLC_DIR}/"
